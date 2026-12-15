package ai.learnharness.android.lan;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import javax.net.ssl.SSLSocket;

/**
 * Outbound mTLS 1.3 client for pairing, pinging, JSON exchange, and binary chunk streaming
 * against a paired peer's LanSyncService.
 */
public final class LanSyncClient {
    private static final int DEFAULT_TIMEOUT_MS = 10_000;
    private static final int PAIR_TIMEOUT_MS = 4_000;

    public static final class PairResult {
        public final boolean paired;
        public final String host;
        public final int port;
        public final String peerKeyId;
        public final String deviceName;
        public final String error;

        public PairResult(boolean paired, String host, int port, String peerKeyId,
                          String deviceName, String error) {
            this.paired = paired;
            this.host = host;
            this.port = port;
            this.peerKeyId = peerKeyId;
            this.deviceName = deviceName;
            this.error = error;
        }
    }

    public static final class HttpResponse {
        public final int status;
        public final byte[] body;

        public HttpResponse(int status, byte[] body) {
            this.status = status;
            this.body = body;
        }
    }

    private final LanIdentityManager identityManager;
    private final LanPairingManager pairingManager;
    private volatile java.util.function.IntSupplier selfPortProvider;

    public LanSyncClient(LanIdentityManager identityManager, LanPairingManager pairingManager) {
        this.identityManager = identityManager;
        this.pairingManager = pairingManager;
    }

    public void setSelfPortProvider(java.util.function.IntSupplier selfPortProvider) {
        this.selfPortProvider = selfPortProvider;
    }

    public PairResult pairWithPeer(List<String> hosts, int port, String expectedPeerKeyId,
                                   String token, String selfDeviceName) {
        return pairWithPeer(hosts, port, expectedPeerKeyId, token, selfDeviceName, 0);
    }

    public PairResult pairWithPeer(List<String> hosts, int port, String expectedPeerKeyId,
                                   String token, String selfDeviceName, int selfPort) {
        if (hosts == null || hosts.isEmpty() || port <= 0 || expectedPeerKeyId == null || expectedPeerKeyId.isEmpty()) {
            return new PairResult(false, "", port, expectedPeerKeyId, "", "Invalid pairing target");
        }
        Set<String> uniqueHosts = new LinkedHashSet<>();
        for (String host : hosts) {
            if (host != null && !host.trim().isEmpty()) {
                uniqueHosts.add(host.trim());
            }
        }
        if (uniqueHosts.isEmpty()) {
            return new PairResult(false, "", port, expectedPeerKeyId, "", "No valid host candidates");
        }
        List<String> errors = new ArrayList<>();
        String firstHost = uniqueHosts.iterator().next();
        for (String host : uniqueHosts) {
            try {
                JSONObject req = new JSONObject();
                req.put("token", token);
                if (selfDeviceName != null && !selfDeviceName.isEmpty()) {
                    req.put("deviceName", selfDeviceName);
                }
                if (selfPort > 0) {
                    req.put("port", selfPort);
                }
                byte[] reqBytes = req.toString().getBytes(StandardCharsets.UTF_8);
                HttpResponse resp = sendRequest(host, port, expectedPeerKeyId, true,
                        "POST", "/lan/pair", reqBytes, PAIR_TIMEOUT_MS);
                String bodyStr = new String(resp.body, StandardCharsets.UTF_8);
                JSONObject json = bodyStr.isEmpty() ? new JSONObject() : new JSONObject(bodyStr);
                if (resp.status >= 200 && resp.status < 300 && json.optBoolean("paired", false)) {
                    pairingManager.addPairedPeer(expectedPeerKeyId);
                    return new PairResult(
                            true,
                            host,
                            port,
                            expectedPeerKeyId,
                            json.optString("deviceName", ""),
                            null
                    );
                }
                errors.add(host + ": HTTP " + resp.status + " " + json.optString("error", bodyStr));
            } catch (Exception e) {
                String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                errors.add(host + ": " + msg);
            }
        }
        return new PairResult(false, firstHost, port, expectedPeerKeyId, "", String.join("; ", errors));
    }

    public JSONObject pingPeer(String host, int port, String expectedPeerKeyId) throws Exception {
        HttpResponse resp = sendRequest(host, port, expectedPeerKeyId, false,
                "GET", "/lan/ping", null, 4_000);
        String bodyStr = new String(resp.body, StandardCharsets.UTF_8);
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("Ping failed HTTP " + resp.status + ": " + bodyStr);
        }
        return new JSONObject(bodyStr);
    }

    public JSONObject exchangeJson(String host, int port, String expectedPeerKeyId,
                                   String method, String path, JSONObject body) throws Exception {
        byte[] reqBytes = body != null ? body.toString().getBytes(StandardCharsets.UTF_8) : null;
        HttpResponse resp = sendRequest(host, port, expectedPeerKeyId, false,
                method != null ? method : "POST", path, reqBytes, 25_000);
        String bodyStr = new String(resp.body, StandardCharsets.UTF_8);
        if (resp.status < 200 || resp.status >= 300) {
            throw new IOException("Exchange failed HTTP " + resp.status + ": " + bodyStr);
        }
        return bodyStr.isEmpty() ? new JSONObject() : new JSONObject(bodyStr);
    }

    public long downloadChunkToStream(String host, int port, String expectedPeerKeyId,
                                      String path, OutputStream out) throws Exception {
        identityManager.ensureIdentity();
        LanTlsContext tlsContext = createTlsContext(expectedPeerKeyId, false);
        try (SSLSocket socket = tlsContext.createClientSocket(host, port, 30_000)) {
            verifyPeerKeyId(socket, expectedPeerKeyId);
            writeHttpRequest(socket.getOutputStream(), host, port, "GET", path, null, getSelfPort());
            InputStream in = socket.getInputStream();
            String headerText = LanSyncService.readHttpHeaders(in);
            int status = parseStatusCode(headerText);
            int contentLength = parseContentLength(headerText);
            if (status < 200 || status >= 300) {
                byte[] err = contentLength > 0 ? LanSyncService.readExactBytes(in, contentLength) : new byte[0];
                throw new IOException("Chunk download failed HTTP " + status + ": " + new String(err, StandardCharsets.UTF_8));
            }
            long total = 0;
            byte[] buf = new byte[16 * 1024];
            if (contentLength >= 0) {
                long remaining = contentLength;
                while (remaining > 0) {
                    int toRead = (int) Math.min(buf.length, remaining);
                    int n = in.read(buf, 0, toRead);
                    if (n < 0) break;
                    out.write(buf, 0, n);
                    total += n;
                    remaining -= n;
                }
            } else {
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    total += n;
                }
            }
            out.flush();
            return total;
        }
    }

    HttpResponse sendRequest(String host, int port, String expectedPeerKeyId, boolean allowExpectedForPair,
                                     String method, String path, byte[] body, int timeoutMs) throws Exception {
        identityManager.ensureIdentity();
        LanTlsContext tlsContext = createTlsContext(expectedPeerKeyId, allowExpectedForPair);
        try (SSLSocket socket = tlsContext.createClientSocket(host, port, timeoutMs)) {
            verifyPeerKeyId(socket, expectedPeerKeyId);
            writeHttpRequest(socket.getOutputStream(), host, port, method, path, body, getSelfPort());
            InputStream in = socket.getInputStream();
            String headerText = LanSyncService.readHttpHeaders(in);
            int status = parseStatusCode(headerText);
            int contentLength = parseContentLength(headerText);
            byte[] respBody;
            if (contentLength >= 0) {
                respBody = LanSyncService.readExactBytes(in, contentLength);
            } else {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    baos.write(buf, 0, n);
                }
                respBody = baos.toByteArray();
            }
            return new HttpResponse(status, respBody);
        }
    }

    private LanTlsContext createTlsContext(String expectedPeerKeyId, boolean allowExpectedForPair) throws Exception {
        return new LanTlsContext(
                identityManager.getPrivateKey(),
                identityManager.getCertificateChain(),
                new LanTlsContext.PeerTrustPolicy() {
                    @Override
                    public boolean isPaired(String peerKeyId) {
                        if (allowExpectedForPair && expectedPeerKeyId != null && expectedPeerKeyId.equals(peerKeyId)) {
                            return true;
                        }
                        return pairingManager.isPaired(peerKeyId);
                    }

                    @Override
                    public boolean isPairingWindowOpen() {
                        return false;
                    }
                });
    }

    private static void verifyPeerKeyId(SSLSocket socket, String expectedPeerKeyId) throws IOException {
        if (expectedPeerKeyId == null || expectedPeerKeyId.isEmpty()) {
            return;
        }
        Certificate[] certs = socket.getSession().getPeerCertificates();
        if (certs == null || certs.length == 0 || !(certs[0] instanceof X509Certificate)) {
            throw new IOException("Missing peer certificate");
        }
        String actual = LanIdentityManager.computePeerKeyId(certs[0].getPublicKey());
        if (!expectedPeerKeyId.equals(actual)) {
            throw new IOException("Peer key ID mismatch");
        }
    }

    private int getSelfPort() {
        java.util.function.IntSupplier provider = this.selfPortProvider;
        return provider != null ? provider.getAsInt() : 0;
    }

    private static void writeHttpRequest(OutputStream out, String host, int port,
                                         String method, String path, byte[] body) throws IOException {
        writeHttpRequest(out, host, port, method, path, body, 0);
    }

    private static void writeHttpRequest(OutputStream out, String host, int port,
                                         String method, String path, byte[] body, int selfPort) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append(method).append(" ").append(path).append(" HTTP/1.1\r\n");
        sb.append("Host: ").append(host).append(":").append(port).append("\r\n");
        if (selfPort > 0) {
            sb.append("X-Lan-Peer-Port: ").append(selfPort).append("\r\n");
        }
        sb.append("Connection: close\r\n");
        if (body != null && body.length > 0) {
            sb.append("Content-Type: application/json; charset=utf-8\r\n");
            sb.append("Content-Length: ").append(body.length).append("\r\n");
        }
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        if (body != null && body.length > 0) {
            out.write(body);
        }
        out.flush();
    }

    private static int parseStatusCode(String headerText) {
        if (headerText == null || headerText.isEmpty()) {
            return 0;
        }
        String[] lines = headerText.split("\r\n");
        if (lines.length == 0) {
            return 0;
        }
        String[] parts = lines[0].split(" ");
        if (parts.length < 2) {
            return 0;
        }
        try {
            return Integer.parseInt(parts[1].trim());
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static int parseContentLength(String headerText) {
        if (headerText == null || headerText.isEmpty()) {
            return -1;
        }
        String[] lines = headerText.split("\r\n");
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon > 0) {
                String name = lines[i].substring(0, colon).trim();
                if ("Content-Length".equalsIgnoreCase(name)) {
                    try {
                        return Integer.parseInt(lines[i].substring(colon + 1).trim());
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
        }
        return -1;
    }
}
