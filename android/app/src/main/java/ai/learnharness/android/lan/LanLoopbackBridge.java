package ai.learnharness.android.lan;

import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Localhost-only (127.0.0.1:0) HTTP bridge for Node.js to invoke outbound mTLS LAN operations
 * (self info, ping, JSON exchange, binary chunk download, and transfer progress).
 * Enforces strict Authorization: Bearer &lt;loopbackToken&gt; on every request.
 */
public final class LanLoopbackBridge {
    private static final class TransferState {
        volatile String status = "pending";
        volatile long bytesTransferred = 0L;
        volatile long totalBytes = -1L;
        volatile String error = null;
    }

    private final LanSyncService lanSyncService;
    private final LanSyncClient lanSyncClient;
    private final String loopbackToken;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final Map<String, TransferState> transfers = new ConcurrentHashMap<>();

    private ServerSocket serverSocket;
    private ExecutorService acceptExecutor;
    private ExecutorService workerExecutor;
    private int boundPort = -1;

    public LanLoopbackBridge(LanSyncService lanSyncService, String loopbackToken) {
        this.lanSyncService = lanSyncService;
        this.loopbackToken = loopbackToken;
        this.lanSyncClient = new LanSyncClient(
                lanSyncService.getIdentityManager(),
                lanSyncService.getPairingManager()
        );
    }

    public synchronized void start() throws IOException {
        if (running.get()) {
            return;
        }
        serverSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        boundPort = serverSocket.getLocalPort();
        running.set(true);
        acceptExecutor = Executors.newSingleThreadExecutor();
        workerExecutor = Executors.newCachedThreadPool();
        acceptExecutor.submit(this::acceptLoop);
    }

    public synchronized void stop() {
        running.set(false);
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

    public int getBoundPort() {
        return boundPort;
    }

    private void acceptLoop() {
        while (running.get() && serverSocket != null && !serverSocket.isClosed()) {
            try {
                Socket client = serverSocket.accept();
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

    private void handleClient(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(30_000);
            InputStream in = s.getInputStream();
            String headerText = LanSyncService.readHttpHeaders(in);
            if (headerText == null || headerText.isEmpty()) {
                return;
            }
            String[] lines = headerText.split("\r\n");
            if (lines.length == 0) {
                return;
            }
            String[] parts = lines[0].split(" ");
            if (parts.length < 2) {
                writeJson(s.getOutputStream(), 400, "{\"error\":\"bad_request\"}");
                return;
            }
            String method = parts[0];
            String fullPath = parts[1];

            String authHeader = null;
            int contentLength = 0;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    String name = lines[i].substring(0, colon).trim();
                    String val = lines[i].substring(colon + 1).trim();
                    if ("Authorization".equalsIgnoreCase(name)) {
                        authHeader = val;
                    } else if ("Content-Length".equalsIgnoreCase(name)) {
                        try {
                            contentLength = Integer.parseInt(val);
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }

            if (loopbackToken == null || loopbackToken.isEmpty()
                    || !("Bearer " + loopbackToken).equals(authHeader)) {
                writeJson(s.getOutputStream(), 401, "{\"error\":\"unauthorized\"}");
                return;
            }

            byte[] bodyBytes = LanSyncService.readExactBytes(in, contentLength);
            JSONObject body = bodyBytes.length > 0
                    ? new JSONObject(new String(bodyBytes, StandardCharsets.UTF_8))
                    : new JSONObject();

            if ("GET".equalsIgnoreCase(method) && "/bridge/self".equals(fullPath)) {
                handleSelf(s.getOutputStream());
                return;
            }
            if ("POST".equalsIgnoreCase(method) && "/bridge/ping".equals(fullPath)) {
                handlePing(body, s.getOutputStream());
                return;
            }
            if ("POST".equalsIgnoreCase(method) && "/bridge/exchange".equals(fullPath)) {
                handleExchange(body, s.getOutputStream());
                return;
            }
            if ("POST".equalsIgnoreCase(method) && "/bridge/download-file".equals(fullPath)) {
                handleDownloadFile(body, s.getOutputStream());
                return;
            }
            if ("GET".equalsIgnoreCase(method) && fullPath.startsWith("/bridge/transfer-progress")) {
                handleTransferProgress(fullPath, s.getOutputStream());
                return;
            }

            writeJson(s.getOutputStream(), 404, "{\"error\":\"not_found\"}");
        } catch (Throwable e) {
            try {
                JSONObject err = new JSONObject();
                err.put("error", e.getMessage() != null ? e.getMessage() : "bridge_error");
                writeJson(socket.getOutputStream(), 500, err.toString());
            } catch (Throwable ignored) {
            }
        }
    }

    private void handleSelf(OutputStream out) throws Exception {
        JSONObject resp = new JSONObject();
        resp.put("ok", true);
        resp.put("peerKeyId", lanSyncService.getIdentityManager().getPeerKeyId());
        resp.put("deviceName", Build.MODEL != null && !Build.MODEL.isEmpty() ? Build.MODEL : "Android");
        resp.put("lanPort", lanSyncService.getBoundPort());

        List<String> candidates = LanSyncService.findLanIpv4Addresses();
        JSONArray candArr = new JSONArray();
        for (String c : candidates) {
            candArr.put(c);
        }
        resp.put("candidates", candArr);

        JSONArray pairedArr = new JSONArray();
        for (String p : lanSyncService.getPairingManager().getPairedPeers()) {
            pairedArr.put(p);
        }
        resp.put("pairedPeers", pairedArr);

        JSONArray discoveredArr = new JSONArray();
        for (LanNsdManager.DiscoveredPeer peer : lanSyncService.getNsdManager().getDiscoveredPeers().values()) {
            JSONObject pObj = new JSONObject();
            pObj.put("serviceName", peer.serviceName);
            pObj.put("host", peer.host);
            pObj.put("port", peer.port);
            pObj.put("peerKeyId", peer.peerKeyId);
            discoveredArr.put(pObj);
        }
        resp.put("discoveredPeers", discoveredArr);
        writeJson(out, 200, resp.toString());
    }

    private void handlePing(JSONObject body, OutputStream out) throws Exception {
        String host = body.optString("host", "");
        int port = body.optInt("port", 0);
        String peerKeyId = body.optString("peerKeyId", "");
        JSONObject resp = lanSyncClient.pingPeer(host, port, peerKeyId);
        writeJson(out, 200, resp.toString());
    }

    private void handleExchange(JSONObject body, OutputStream out) throws Exception {
        String host = body.optString("host", "");
        int port = body.optInt("port", 0);
        String peerKeyId = body.optString("peerKeyId", "");
        String method = body.optString("method", "POST");
        String path = body.optString("path", "");
        JSONObject payload = body.optJSONObject("body");
        JSONObject resp = lanSyncClient.exchangeJson(host, port, peerKeyId, method, path, payload);
        writeJson(out, 200, resp.toString());
    }

    private void handleDownloadFile(JSONObject body, OutputStream out) throws Exception {
        String host = body.optString("host", "");
        int port = body.optInt("port", 0);
        String peerKeyId = body.optString("peerKeyId", "");
        String path = body.optString("path", "");
        String destPath = body.optString("destPath", "");
        String transferId = body.optString("transferId", "");
        long totalBytes = body.optLong("totalBytes", -1L);

        if (host.isEmpty() || port <= 0 || path.isEmpty() || destPath.isEmpty()) {
            writeJson(out, 400, "{\"error\":\"missing_download_params\"}");
            return;
        }

        TransferState state = null;
        if (!transferId.isEmpty()) {
            state = new TransferState();
            state.status = "running";
            state.totalBytes = totalBytes;
            transfers.put(transferId, state);
        }

        File dest = new File(destPath);
        File parent = dest.getParentFile();
        if (parent != null && !parent.exists()) {
            parent.mkdirs();
        }

        try (FileOutputStream fos = new FileOutputStream(dest)) {
            long written = lanSyncClient.downloadChunkToStream(host, port, peerKeyId, path, fos);
            if (state != null) {
                state.bytesTransferred = written;
                state.status = "completed";
            }
            JSONObject resp = new JSONObject();
            resp.put("ok", true);
            resp.put("bytesTransferred", written);
            resp.put("destPath", destPath);
            writeJson(out, 200, resp.toString());
        } catch (Exception e) {
            if (state != null) {
                state.status = "failed";
                state.error = e.getMessage();
            }
            throw e;
        }
    }

    private void handleTransferProgress(String fullPath, OutputStream out) throws Exception {
        String transferId = extractQueryParam(fullPath, "transferId");
        TransferState state = transferId != null ? transfers.get(transferId) : null;
        JSONObject resp = new JSONObject();
        resp.put("transferId", transferId != null ? transferId : "");
        if (state == null) {
            resp.put("status", "unknown");
            resp.put("bytesTransferred", 0);
            resp.put("totalBytes", -1);
        } else {
            resp.put("status", state.status);
            resp.put("bytesTransferred", state.bytesTransferred);
            resp.put("totalBytes", state.totalBytes);
            if (state.error != null) {
                resp.put("error", state.error);
            }
        }
        writeJson(out, 200, resp.toString());
    }

    private static String extractQueryParam(String fullPath, String key) {
        int q = fullPath.indexOf('?');
        if (q < 0) return null;
        String query = fullPath.substring(q + 1);
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && key.equals(pair.substring(0, eq))) {
                try {
                    return URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8.name());
                } catch (Exception e) {
                    return pair.substring(eq + 1);
                }
            }
        }
        return null;
    }

    private static void writeJson(OutputStream out, int status, String json) throws IOException {
        byte[] bytes = (json != null ? json : "").getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " OK\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }
}
