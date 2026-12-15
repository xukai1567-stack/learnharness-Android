package ai.learnharness.android.lan;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;

/**
 * Independent TLS 1.3 LAN sync server.
 * Only proxies authenticated, paired requests to local 127.0.0.1 Node /api/lan/internal/*
 * using a loopback Bearer Token. Never exposes the main app, forwards Cookies, or returns
 * book/course/manifest/reading-position data to unpaired peers.
 */
public final class LanSyncService {
    private static final String INTERNAL_PREFIX = "/api/lan/internal/";

    private final Context context;
    private final LanIdentityManager identityManager;
    private final LanPairingManager pairingManager;
    private final LanNsdManager nsdManager;
    private final int nodePort;
    private final String loopbackBearerToken;

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean paused = new AtomicBoolean(false);
    private ExecutorService acceptExecutor;
    private ExecutorService workerExecutor;
    private SSLServerSocket serverSocket;
    private int boundPort = -1;

    public LanSyncService(Context context, int nodePort, String loopbackBearerToken) {
        this(
                new LanIdentityManager(),
                new LanPairingManager(context.getApplicationContext()),
                new LanNsdManager(context.getApplicationContext()),
                nodePort,
                loopbackBearerToken
        );
    }

    public LanSyncService(LanIdentityManager identityManager,
                          LanPairingManager pairingManager,
                          LanNsdManager nsdManager,
                          int nodePort,
                          String loopbackBearerToken) {
        this.context = null;
        this.identityManager = identityManager;
        this.pairingManager = pairingManager;
        this.nsdManager = nsdManager;
        this.nodePort = nodePort;
        this.loopbackBearerToken = loopbackBearerToken;
    }

    public synchronized void start(int preferredPort) throws Exception {
        if (running.get()) {
            return;
        }
        identityManager.ensureIdentity();
        LanTlsContext tlsContext = new LanTlsContext(
                identityManager.getPrivateKey(),
                identityManager.getCertificateChain(),
                new LanTlsContext.PeerTrustPolicy() {
                    @Override
                    public boolean isPaired(String peerKeyId) {
                        return pairingManager.isPaired(peerKeyId);
                    }

                    @Override
                    public boolean isPairingWindowOpen() {
                        return pairingManager.hasActiveInvite();
                    }
                });

        serverSocket = tlsContext.createServerSocket(preferredPort);
        boundPort = serverSocket.getLocalPort();
        running.set(true);
        paused.set(false);

        acceptExecutor = Executors.newSingleThreadExecutor();
        workerExecutor = Executors.newCachedThreadPool();
        acceptExecutor.submit(this::acceptLoop);

        if (nsdManager != null) {
            String serviceName = "LearnHarness-" + getDeviceName().replaceAll("[^a-zA-Z0-9-]", "");
            nsdManager.start(serviceName, boundPort, identityManager.getPeerKeyId());
        }
    }

    public synchronized void stop() {
        running.set(false);
        if (nsdManager != null) {
            nsdManager.stop();
        }
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
            }
            serverSocket = null;
        }
        if (acceptExecutor != null) {
            acceptExecutor.shutdownNow();
            acceptExecutor = null;
        }
        if (workerExecutor != null) {
            workerExecutor.shutdownNow();
            workerExecutor = null;
        }
        boundPort = -1;
    }

    public void pause() {
        paused.set(true);
    }

    public void resume() {
        paused.set(false);
    }

    public boolean isPaused() {
        return paused.get();
    }

    public void revokeAll() {
        pairingManager.clearActiveInvites();
        pairingManager.clearAllPairedPeers();
    }

    public int getBoundPort() {
        return boundPort;
    }

    public LanPairingManager getPairingManager() {
        return pairingManager;
    }

    public LanNsdManager getNsdManager() {
        return nsdManager;
    }

    public LanIdentityManager getIdentityManager() {
        return identityManager;
    }

    public String createPairingQrJson() throws Exception {
        identityManager.ensureIdentity();
        List<String> candidates = findLanIpv4Addresses();
        String host = candidates.isEmpty() ? "127.0.0.1" : candidates.get(0);
        if (candidates.isEmpty()) {
            candidates = Collections.singletonList(host);
        }
        LanPairingManager.PairingPayload payload = pairingManager.createInvite(
                host, candidates, boundPort > 0 ? boundPort : 0, identityManager.getPeerKeyId(), getDeviceName());
        return LanPairingManager.encodeQrPayload(payload);
    }

    static String getDeviceName() {
        return Build.MODEL != null && !Build.MODEL.isEmpty() ? Build.MODEL : "Android";
    }

    private void acceptLoop() {
        while (running.get() && serverSocket != null && !serverSocket.isClosed()) {
            try {
                SSLSocket client = (SSLSocket) serverSocket.accept();
                if (workerExecutor != null) {
                    workerExecutor.submit(() -> handleClient(client));
                } else {
                    client.close();
                }
            } catch (IOException e) {
                if (!running.get()) {
                    break;
                }
            }
        }
    }

    private void handleClient(SSLSocket socket) {
        try (SSLSocket s = socket) {
            s.setSoTimeout(15_000);
            s.startHandshake();
            Certificate[] peerCerts = s.getSession().getPeerCertificates();
            if (peerCerts == null || peerCerts.length == 0 || !(peerCerts[0] instanceof X509Certificate)) {
                writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"missing_peer_cert\"}");
                return;
            }
            String peerKeyId = LanIdentityManager.computePeerKeyId(peerCerts[0].getPublicKey());

            InputStream in = s.getInputStream();
            String headerText = readHttpHeaders(in);
            if (headerText == null || headerText.isEmpty()) {
                return;
            }
            String[] headerLines = headerText.split("\r\n");
            if (headerLines.length == 0 || headerLines[0].isEmpty()) {
                return;
            }
            String[] parts = headerLines[0].split(" ");
            if (parts.length < 2) {
                writeHttpResponse(s.getOutputStream(), 400, "{\"error\":\"bad_request\"}");
                return;
            }
            String method = parts[0];
            String path = parts[1];

            int contentLength = 0;
            String peerPortHeader = null;
            for (int i = 1; i < headerLines.length; i++) {
                String line = headerLines[i];
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim();
                    if ("Content-Length".equalsIgnoreCase(name)) {
                        try {
                            contentLength = Integer.parseInt(line.substring(colon + 1).trim());
                        } catch (NumberFormatException ignored) {
                        }
                    } else if ("X-Lan-Peer-Port".equalsIgnoreCase(name)) {
                        peerPortHeader = line.substring(colon + 1).trim();
                    }
                }
            }
            String clientIp = s.getInetAddress() != null ? s.getInetAddress().getHostAddress() : null;

            if (paused.get()) {
                writeHttpResponse(s.getOutputStream(), 503, "{\"error\":\"lan_sync_paused\"}");
                return;
            }

            // Pairing endpoint: only consumes one-time token; never leaks library data.
            if ("POST".equalsIgnoreCase(method) && "/lan/pair".equals(path)) {
                byte[] body = readExactBytes(in, contentLength);
                JSONObject req = body.length > 0
                        ? new JSONObject(new String(body, StandardCharsets.UTF_8))
                        : new JSONObject();
                String token = req.optString("token", "");
                if (!pairingManager.consumeToken(token)) {
                    writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"invalid_or_expired_token\"}");
                    return;
                }
                pairingManager.addPairedPeer(peerKeyId);
                String pairClientIp = clientIp != null ? clientIp : "";
                int clientPort = req.optInt("port", 0);
                notifyNodePeerPaired(peerKeyId, req.optString("deviceName", ""), pairClientIp, clientPort);
                JSONObject resp = new JSONObject();
                resp.put("paired", true);
                resp.put("peerKeyId", identityManager.getPeerKeyId());
                resp.put("deviceName", getDeviceName());
                resp.put("port", boundPort);
                writeHttpResponse(s.getOutputStream(), 200, resp.toString());
                return;
            }

            // Strict unpaired gate: never return book titles, courses, manifests, or reading positions.
            if (!pairingManager.isPaired(peerKeyId)) {
                writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"unpaired\"}");
                return;
            }

            if ("GET".equalsIgnoreCase(method) && "/lan/ping".equals(path)) {
                JSONObject resp = new JSONObject();
                resp.put("ok", true);
                resp.put("peerKeyId", identityManager.getPeerKeyId());
                resp.put("deviceName", getDeviceName());
                resp.put("port", boundPort);
                resp.put("ts", System.currentTimeMillis());
                writeHttpResponse(s.getOutputStream(), 200, resp.toString());
                return;
            }

            if ("GET".equalsIgnoreCase(method)
                    && ("/lan/chunk".equals(path) || path.startsWith("/lan/chunk?"))
                    && !path.contains("..")) {
                String internalPath = INTERNAL_PREFIX + "chunk" + path.substring("/lan/chunk".length());
                streamChunkFromLocalNode(internalPath, peerKeyId, clientIp, peerPortHeader, s.getOutputStream());
                return;
            }

            // Only allow /api/lan/internal/* paths, no traversal.
            if (!path.startsWith(INTERNAL_PREFIX) || path.contains("..")) {
                writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"forbidden_path\"}");
                return;
            }

            byte[] body = readExactBytes(in, contentLength);
            forwardToLocalNode(method, path, peerKeyId, clientIp, peerPortHeader, body, s.getOutputStream());
        } catch (Throwable t) {
            Log.w("LanSyncService", "handleClient error: " + t.getMessage(), t);
        }
    }

    private void notifyNodePeerPaired(String peerKeyId, String deviceName, String host, int port) {
        if (nodePort <= 0) {
            return;
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("peerKeyId", peerKeyId);
            payload.put("certSha256", peerKeyId);
            if (deviceName != null && !deviceName.isEmpty()) {
                payload.put("displayName", deviceName);
                payload.put("deviceName", deviceName);
            }
            if (host != null && !host.isEmpty()) {
                payload.put("host", host);
            }
            if (port > 0) {
                payload.put("port", port);
            }
            URL url = new URL("http://127.0.0.1:" + nodePort + INTERNAL_PREFIX + "peer-paired");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Authorization", "Bearer " + loopbackBearerToken);
            conn.setRequestProperty("X-Lan-Peer-Key-Id", peerKeyId);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            }
            conn.getResponseCode();
            conn.disconnect();
        } catch (Throwable t) {
            Log.w("LanSyncService", "handleClient error: " + t.getMessage(), t);
        }
    }

    private void streamChunkFromLocalNode(String path, String peerKeyId, String clientIp, String peerPortHeader, OutputStream clientOut)
            throws IOException {
        URL url = new URL("http://127.0.0.1:" + nodePort + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("Authorization", "Bearer " + loopbackBearerToken);
        conn.setRequestProperty("X-Lan-Peer-Key-Id", peerKeyId);
        if (clientIp != null && !clientIp.isEmpty()) {
            conn.setRequestProperty("X-Lan-Peer-Host", clientIp);
        }
        if (peerPortHeader != null && !peerPortHeader.isEmpty()) {
            conn.setRequestProperty("X-Lan-Peer-Port", peerPortHeader);
        }
        int status = conn.getResponseCode();
        if (status >= 400) {
            InputStream err = conn.getErrorStream();
            String errBody = err != null ? new String(readAllBytes(err), StandardCharsets.UTF_8) : "{\"error\":\"chunk_failed\"}";
            writeHttpResponse(clientOut, status, errBody);
            return;
        }
        long contentLength = conn.getContentLengthLong();
        StringBuilder header = new StringBuilder();
        header.append("HTTP/1.1 ").append(status).append(" OK\r\n");
        header.append("Content-Type: application/octet-stream\r\n");
        if (contentLength >= 0) {
            header.append("Content-Length: ").append(contentLength).append("\r\n");
        }
        header.append("Connection: close\r\n\r\n");
        clientOut.write(header.toString().getBytes(StandardCharsets.US_ASCII));
        try (InputStream in = conn.getInputStream()) {
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                clientOut.write(buf, 0, n);
            }
        }
        clientOut.flush();
    }

    private void forwardToLocalNode(String method, String path, String peerKeyId, String clientIp, String peerPortHeader, byte[] body, OutputStream clientOut)
            throws IOException {
        URL url = new URL("http://127.0.0.1:" + nodePort + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(45000);
        // Loopback Bearer Token only; never forward Cookies.
        conn.setRequestProperty("Authorization", "Bearer " + loopbackBearerToken);
        conn.setRequestProperty("X-Lan-Peer-Key-Id", peerKeyId);
        if (clientIp != null && !clientIp.isEmpty()) {
            conn.setRequestProperty("X-Lan-Peer-Host", clientIp);
        }
        if (peerPortHeader != null && !peerPortHeader.isEmpty()) {
            conn.setRequestProperty("X-Lan-Peer-Port", peerPortHeader);
        }
        conn.setRequestProperty("Content-Type", "application/json");
        if (body != null && body.length > 0 && ("POST".equalsIgnoreCase(method) || "PUT".equalsIgnoreCase(method))) {
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }
        }
        int status = conn.getResponseCode();
        InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        String respBody = "";
        if (in != null) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) {
                baos.write(buf, 0, n);
            }
            respBody = baos.toString(StandardCharsets.UTF_8.name());
        }
        writeHttpResponse(clientOut, status, respBody);
    }

    static String readHttpHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
        int prev3 = -1;
        int prev2 = -1;
        int prev1 = -1;
        int b;
        while ((b = in.read()) != -1) {
            headerBuf.write(b);
            if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && b == '\n') {
                break;
            }
            prev3 = prev2;
            prev2 = prev1;
            prev1 = b;
            if (headerBuf.size() > 64 * 1024) {
                throw new IOException("HTTP header too large");
            }
        }
        return headerBuf.toString(StandardCharsets.US_ASCII.name());
    }

    public static final int MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024;

    static byte[] readExactBytes(InputStream in, int contentLength) throws IOException {
        if (contentLength > MAX_HTTP_BODY_BYTES) {
            throw new IOException("HTTP body too large: " + contentLength);
        }
        if (contentLength <= 0) {
            return new byte[0];
        }
        byte[] buf = new byte[contentLength];
        int offset = 0;
        while (offset < contentLength) {
            int n = in.read(buf, offset, contentLength - offset);
            if (n < 0) {
                break;
            }
            offset += n;
        }
        if (offset == contentLength) {
            return buf;
        }
        byte[] truncated = new byte[offset];
        System.arraycopy(buf, 0, truncated, 0, offset);
        return truncated;
    }

    private static byte[] readAllBytes(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) {
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    private static void writeHttpResponse(OutputStream out, int status, String jsonBody) throws IOException {
        byte[] bytes = (jsonBody != null ? jsonBody : "").getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " OK\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    public static String findLanIpv4Address() {
        List<String> list = findLanIpv4Addresses();
        return list.isEmpty() ? null : list.get(0);
    }

    public static List<String> findLanIpv4Addresses() {
        List<String> preferred = new ArrayList<>();
        List<String> secondary = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            for (NetworkInterface iface : Collections.list(ifaces)) {
                if (!iface.isUp() || iface.isLoopback()) {
                    continue;
                }
                String name = iface.getName() != null ? iface.getName().toLowerCase(Locale.ROOT) : "";
                if (isBlockedInterface(name)) {
                    continue;
                }
                boolean isWifiOrHotspot = isPreferredInterface(name);
                for (InetAddress addr : Collections.list(iface.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (isPrivateIpv4(ip)) {
                            if (isWifiOrHotspot) {
                                if (!preferred.contains(ip)) preferred.add(ip);
                            } else {
                                if (!secondary.contains(ip)) secondary.add(ip);
                            }
                        }
                    }
                }
            }
        } catch (Throwable t) {
            Log.w("LanSyncService", "handleClient error: " + t.getMessage(), t);
        }
        List<String> result = new ArrayList<>(preferred);
        for (String ip : secondary) {
            if (!result.contains(ip)) {
                result.add(ip);
            }
        }
        return result;
    }

    static boolean isBlockedInterface(String lowerName) {
        return lowerName.startsWith("rmnet")
                || lowerName.startsWith("ccmni")
                || lowerName.startsWith("tun")
                || lowerName.startsWith("ppp")
                || lowerName.startsWith("utun")
                || lowerName.startsWith("wg");
    }

    static boolean isPreferredInterface(String lowerName) {
        return lowerName.startsWith("wlan")
                || lowerName.startsWith("ap")
                || lowerName.startsWith("swlan")
                || lowerName.startsWith("softap");
    }

    static boolean isPrivateIpv4(String ip) {
        if (ip == null) {
            return false;
        }
        String[] parts = ip.split("\\.");
        if (parts.length != 4) {
            return false;
        }
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            if (a == 10) return true;
            if (a == 192 && b == 168) return true;
            if (a == 172 && b >= 16 && b <= 31) return true;
        } catch (NumberFormatException ignored) {
        }
        return false;
    }
}
