package ai.learnharness.android.lan;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Manages short-lived (120s) one-time pairing invite tokens, anti-replay/expiration checks,
 * QR JSON payload encoding/decoding, and paired peerKeyId persistence.
 */
public final class LanPairingManager {
    public static final long INVITE_TTL_MS = 120_000L;
    private static final String PREFS_NAME = "learnharness_lan_pairing";
    private static final String KEY_PAIRED_PEERS = "paired_peer_key_ids";

    public interface Clock {
        long nowMs();
    }

    public static final class PairingPayload {
        public final int version;
        public final String host;
        public final List<String> candidates;
        public final int port;
        public final String peerKeyId;
        public final String token;
        public final String deviceName;
        public final long expiresAtMs;

        public PairingPayload(int version, String host, int port, String peerKeyId,
                              String token, String deviceName, long expiresAtMs) {
            this(version, host, Collections.singletonList(host), port, peerKeyId, token, deviceName, expiresAtMs);
        }

        public PairingPayload(int version, String host, List<String> candidates, int port, String peerKeyId,
                              String token, String deviceName, long expiresAtMs) {
            this.version = version;
            this.host = host;
            this.candidates = candidates != null && !candidates.isEmpty()
                    ? Collections.unmodifiableList(new ArrayList<>(candidates))
                    : Collections.singletonList(host);
            this.port = port;
            this.peerKeyId = peerKeyId;
            this.token = token;
            this.deviceName = deviceName;
            this.expiresAtMs = expiresAtMs;
        }
    }

    private final Clock clock;
    private final SecureRandom random = new SecureRandom();
    private final Map<String, Long> activeTokens = new HashMap<>();
    private final Set<String> pairedPeers = new HashSet<>();
    private final SharedPreferences prefs;

    public LanPairingManager(Context context) {
        this(context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE), System::currentTimeMillis);
    }

    public LanPairingManager(SharedPreferences prefs, Clock clock) {
        this.prefs = prefs;
        this.clock = clock != null ? clock : System::currentTimeMillis;
        if (this.prefs != null) {
            Set<String> saved = this.prefs.getStringSet(KEY_PAIRED_PEERS, null);
            if (saved != null) {
                pairedPeers.addAll(saved);
            }
        }
    }

    public synchronized PairingPayload createInvite(String host, int port, String peerKeyId, String deviceName) {
        return createInvite(host, Collections.singletonList(host), port, peerKeyId, deviceName);
    }

    public synchronized PairingPayload createInvite(String host, List<String> candidates, int port,
                                                    String peerKeyId, String deviceName) {
        purgeExpiredLocked();
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        String token = LanIdentityManager.computeSha256Hex(bytes).substring(0, 32);
        long expiresAt = clock.nowMs() + INVITE_TTL_MS;
        activeTokens.put(token, expiresAt);
        return new PairingPayload(1, host, candidates, port, peerKeyId, token,
                deviceName != null ? deviceName : "Android", expiresAt);
    }

    public synchronized boolean consumeToken(String token) {
        purgeExpiredLocked();
        if (token == null || token.isEmpty()) {
            return false;
        }
        Long expiresAt = activeTokens.remove(token);
        if (expiresAt == null) {
            return false;
        }
        return clock.nowMs() <= expiresAt;
    }

    public synchronized boolean hasActiveInvite() {
        purgeExpiredLocked();
        return !activeTokens.isEmpty();
    }

    public synchronized void clearActiveInvites() {
        activeTokens.clear();
    }

    public synchronized void addPairedPeer(String peerKeyId) {
        if (peerKeyId == null || peerKeyId.isEmpty()) {
            return;
        }
        pairedPeers.add(peerKeyId);
        persistPeersLocked();
    }

    public synchronized void removePairedPeer(String peerKeyId) {
        if (peerKeyId == null) {
            return;
        }
        pairedPeers.remove(peerKeyId);
        persistPeersLocked();
    }

    public synchronized boolean isPaired(String peerKeyId) {
        return peerKeyId != null && pairedPeers.contains(peerKeyId);
    }

    public synchronized Set<String> getPairedPeers() {
        return Collections.unmodifiableSet(new HashSet<>(pairedPeers));
    }

    public synchronized void clearAllPairedPeers() {
        pairedPeers.clear();
        persistPeersLocked();
    }

    private void purgeExpiredLocked() {
        long now = clock.nowMs();
        Iterator<Map.Entry<String, Long>> it = activeTokens.entrySet().iterator();
        while (it.hasNext()) {
            if (now > it.next().getValue()) {
                it.remove();
            }
        }
    }

    private void persistPeersLocked() {
        if (prefs != null) {
            prefs.edit().putStringSet(KEY_PAIRED_PEERS, new HashSet<>(pairedPeers)).apply();
        }
    }

    public static String encodeQrPayload(PairingPayload payload) throws JSONException {
        JSONObject obj = new JSONObject();
        obj.put("v", payload.version);
        obj.put("host", payload.host);
        if (payload.candidates != null && !payload.candidates.isEmpty()) {
            JSONArray arr = new JSONArray();
            for (String c : payload.candidates) {
                if (c != null && !c.isEmpty()) {
                    arr.put(c);
                }
            }
            obj.put("candidates", arr);
        }
        obj.put("port", payload.port);
        obj.put("peerKeyId", payload.peerKeyId);
        obj.put("token", payload.token);
        obj.put("name", payload.deviceName);
        obj.put("exp", payload.expiresAtMs);
        return obj.toString();
    }

    public static PairingPayload parseQrPayload(String json) throws JSONException {
        if (json == null || json.trim().isEmpty()) {
            throw new JSONException("Empty QR payload");
        }
        JSONObject obj = new JSONObject(json);
        int v = obj.optInt("v", 0);
        String host = obj.optString("host", "");
        int port = obj.optInt("port", -1);
        String peerKeyId = obj.optString("peerKeyId", "");
        String token = obj.optString("token", "");
        String name = obj.optString("name", "LearnHarness");
        long exp = obj.optLong("exp", 0L);
        if (v != 1 || host.isEmpty() || port <= 0 || port > 65535 || peerKeyId.isEmpty() || token.isEmpty()) {
            throw new JSONException("Invalid pairing QR payload fields");
        }
        List<String> candidates = new ArrayList<>();
        JSONArray arr = obj.optJSONArray("candidates");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String c = arr.optString(i, "");
                if (!c.isEmpty() && !candidates.contains(c)) {
                    candidates.add(c);
                }
            }
        }
        if (!candidates.contains(host)) {
            candidates.add(0, host);
        }
        return new PairingPayload(v, host, candidates, port, peerKeyId, token, name, exp);
    }
}
