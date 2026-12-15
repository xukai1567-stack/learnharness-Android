package ai.learnharness.android.lan;

import android.content.Context;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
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

    private final Context context;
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
        this(null, lanSyncService, loopbackToken);
    }

    public LanLoopbackBridge(Context context, LanSyncService lanSyncService, String loopbackToken) {
        this.context = context != null ? context.getApplicationContext() : null;
        this.lanSyncService = lanSyncService;
        this.loopbackToken = loopbackToken;
        this.lanSyncClient = new LanSyncClient(
                lanSyncService.getIdentityManager(),
                lanSyncService.getPairingManager()
        );
        this.lanSyncClient.setSelfPortProvider(lanSyncService::getBoundPort);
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
            String xTokenHeader = null;
            int contentLength = 0;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    String name = lines[i].substring(0, colon).trim();
                    String val = lines[i].substring(colon + 1).trim();
                    if ("Authorization".equalsIgnoreCase(name)) {
                        authHeader = val;
                    } else if ("X-Lh-Internal-Token".equalsIgnoreCase(name)) {
                        xTokenHeader = val;
                    } else if ("Content-Length".equalsIgnoreCase(name)) {
                        try {
                            contentLength = Integer.parseInt(val);
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }

            boolean authorized = loopbackToken != null && !loopbackToken.isEmpty()
                    && (("Bearer " + loopbackToken).equals(authHeader) || loopbackToken.equals(xTokenHeader));
            if (!authorized) {
                writeJson(s.getOutputStream(), 401, "{\"error\":\"unauthorized\"}");
                return;
            }

            byte[] bodyBytes = LanSyncService.readExactBytes(in, contentLength);
            JSONObject body = bodyBytes.length > 0
                    ? new JSONObject(new String(bodyBytes, StandardCharsets.UTF_8))
                    : new JSONObject();

            if ("GET".equalsIgnoreCase(method) && ("/bridge/self".equals(fullPath) || "/bridge/status".equals(fullPath))) {
                handleSelf(s.getOutputStream());
                return;
            }
            if ("POST".equalsIgnoreCase(method) && "/bridge/pair".equals(fullPath)) {
                handlePair(body, s.getOutputStream());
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
            if ("POST".equalsIgnoreCase(method) && "/bridge/manifest".equals(fullPath)) {
                handleManifest(body, s.getOutputStream());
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
        resp.put("host", candidates.isEmpty() ? "" : candidates.get(0));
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

    private String[] resolveHostPort(JSONObject body, String peerKeyId) {
        String host = body.optString("host", "").trim();
        int port = body.optInt("port", 0);
        if ((host.isEmpty() || port <= 0) && peerKeyId != null && !peerKeyId.isEmpty()) {
            LanNsdManager.DiscoveredPeer discovered = lanSyncService.getNsdManager().getDiscoveredPeers().get(peerKeyId);
            if (discovered != null) {
                if (host.isEmpty()) host = discovered.host;
                if (port <= 0) port = discovered.port;
            }
        }
        return new String[]{host, Integer.toString(port)};
    }

    private static final class EndpointCandidate {
        final String host;
        final int port;

        EndpointCandidate(String host, int port) {
            this.host = host;
            this.port = port;
        }
    }

    @FunctionalInterface
    private interface EndpointAction<T> {
        T run(String host, int port) throws Exception;
    }

    private List<EndpointCandidate> buildEndpointCandidates(String host, int port, String peerKeyId) {
        List<EndpointCandidate> candidates = new java.util.ArrayList<>();
        if (host != null && !host.isEmpty() && port > 0) {
            candidates.add(new EndpointCandidate(host, port));
            if (port != ai.learnharness.android.RuntimeService.DEFAULT_LAN_SYNC_PORT) {
                candidates.add(new EndpointCandidate(host, ai.learnharness.android.RuntimeService.DEFAULT_LAN_SYNC_PORT));
            }
        }
        if (peerKeyId != null && !peerKeyId.isEmpty() && lanSyncService.getNsdManager() != null) {
            LanNsdManager.DiscoveredPeer discovered = lanSyncService.getNsdManager().getDiscoveredPeers().get(peerKeyId);
            if (discovered != null && discovered.host != null && !discovered.host.isEmpty() && discovered.port > 0) {
                boolean duplicate = false;
                for (EndpointCandidate c : candidates) {
                    if (c.host.equals(discovered.host) && c.port == discovered.port) {
                        duplicate = true;
                        break;
                    }
                }
                if (!duplicate) {
                    candidates.add(new EndpointCandidate(discovered.host, discovered.port));
                }
            }
        }
        return candidates;
    }

    private <T> T runWithEndpointFallback(String host, int port, String peerKeyId,
                                          EndpointAction<T> action, EndpointCandidate[] resolvedOut) throws Exception {
        List<EndpointCandidate> candidates = buildEndpointCandidates(host, port, peerKeyId);
        if (candidates.isEmpty()) {
            throw new IOException("no_known_endpoint");
        }
        Exception lastError = null;
        for (EndpointCandidate candidate : candidates) {
            try {
                T result = action.run(candidate.host, candidate.port);
                if (resolvedOut != null && resolvedOut.length > 0) {
                    resolvedOut[0] = candidate;
                }
                return result;
            } catch (IOException e) {
                lastError = e;
            }
        }
        throw lastError != null ? lastError : new IOException("endpoint_unreachable");
    }

    private void handlePair(JSONObject body, OutputStream out) throws Exception {
        JSONObject source = body;
        String qrJson = body.optString("qrJson", "").trim();
        if (!qrJson.isEmpty()) {
            source = new JSONObject(qrJson);
        }
        List<String> hosts = new java.util.ArrayList<>();
        String primaryHost = source.optString("host", "").trim();
        if (!primaryHost.isEmpty()) {
            hosts.add(primaryHost);
        }
        JSONArray candidates = source.optJSONArray("candidates");
        if (candidates != null) {
            for (int i = 0; i < candidates.length(); i++) {
                String c = candidates.optString(i, "").trim();
                if (!c.isEmpty() && !hosts.contains(c)) {
                    hosts.add(c);
                }
            }
        }
        int port = source.optInt("port", 0);
        String peerKeyId = source.optString("peerKeyId", "").trim();
        String token = source.optString("token", "").trim();
        String selfDeviceName = body.optString("selfDeviceName", "").trim();
        if (selfDeviceName.isEmpty()) {
            selfDeviceName = LanSyncService.getDeviceName();
        }
        LanSyncClient.PairResult result = lanSyncClient.pairWithPeer(
                hosts, port, peerKeyId, token, selfDeviceName, lanSyncService.getBoundPort());
        JSONObject resp = new JSONObject();
        resp.put("ok", result.paired);
        resp.put("paired", result.paired);
        resp.put("peerKeyId", result.peerKeyId != null ? result.peerKeyId : "");
        resp.put("deviceName", result.deviceName != null ? result.deviceName : "");
        resp.put("fingerprint", result.peerKeyId != null ? result.peerKeyId : "");
        resp.put("host", result.host != null ? result.host : "");
        resp.put("port", result.port);
        if (!result.paired && result.error != null && !result.error.isEmpty()) {
            resp.put("error", result.error);
        }
        writeJson(out, 200, resp.toString());
    }

    private void handlePing(JSONObject body, OutputStream out) throws Exception {
        String peerKeyId = body.optString("peerKeyId", "");
        String[] hp = resolveHostPort(body, peerKeyId);
        String host = hp[0];
        int port = Integer.parseInt(hp[1]);
        if (host.isEmpty() || port <= 0) {
            JSONObject resp = new JSONObject();
            resp.put("ok", false);
            resp.put("online", false);
            resp.put("error", "no_known_endpoint");
            writeJson(out, 200, resp.toString());
            return;
        }
        long start = System.currentTimeMillis();
        try {
            EndpointCandidate[] resolved = new EndpointCandidate[1];
            JSONObject resp = runWithEndpointFallback(host, port, peerKeyId,
                    (h, p) -> lanSyncClient.pingPeer(h, p, peerKeyId), resolved);
            String resolvedHost = resolved[0] != null ? resolved[0].host : host;
            int resolvedPort = resolved[0] != null ? resolved[0].port : port;
            resp.put("online", true);
            resp.put("host", resolvedHost);
            resp.put("port", resolvedPort);
            resp.put("resolvedHost", resolvedHost);
            resp.put("resolvedPort", resolvedPort);
            resp.put("rttMs", Math.max(1L, System.currentTimeMillis() - start));
            writeJson(out, 200, resp.toString());
        } catch (Exception e) {
            JSONObject resp = new JSONObject();
            resp.put("ok", false);
            resp.put("online", false);
            resp.put("host", host);
            resp.put("port", port);
            resp.put("error", e.getMessage() != null ? e.getMessage() : "ping_failed");
            writeJson(out, 200, resp.toString());
        }
    }

    private void handleExchange(JSONObject body, OutputStream out) throws Exception {
        String peerKeyId = body.optString("peerKeyId", "");
        String[] hp = resolveHostPort(body, peerKeyId);
        String host = hp[0];
        int port = Integer.parseInt(hp[1]);
        String method = body.optString("method", "POST");
        String path = body.optString("path", "/api/lan/internal/exchange");
        if (path.isEmpty()) path = "/api/lan/internal/exchange";
        JSONObject payload = body.optJSONObject("body");
        if (payload == null) payload = body.optJSONObject("payload");
        final String reqMethod = method;
        final String reqPath = path;
        final JSONObject reqPayload = payload;
        EndpointCandidate[] resolved = new EndpointCandidate[1];
        JSONObject resp = runWithEndpointFallback(host, port, peerKeyId,
                (h, p) -> lanSyncClient.exchangeJson(h, p, peerKeyId, reqMethod, reqPath, reqPayload), resolved);
        if (resolved[0] != null) {
            resp.put("resolvedHost", resolved[0].host);
            resp.put("resolvedPort", resolved[0].port);
        }
        writeJson(out, 200, resp.toString());
    }

    private void handleManifest(JSONObject body, OutputStream out) throws Exception {
        String peerKeyId = body.optString("peerKeyId", "");
        String[] hp = resolveHostPort(body, peerKeyId);
        String host = hp[0];
        int port = Integer.parseInt(hp[1]);
        String docId = body.optString("docId", "");
        String path = "/api/lan/internal/manifest?docId=" + java.net.URLEncoder.encode(docId, StandardCharsets.UTF_8.name());
        EndpointCandidate[] resolved = new EndpointCandidate[1];
        JSONObject resp = runWithEndpointFallback(host, port, peerKeyId,
                (h, p) -> lanSyncClient.exchangeJson(h, p, peerKeyId, "GET", path, null), resolved);
        if (resolved[0] != null) {
            resp.put("resolvedHost", resolved[0].host);
            resp.put("resolvedPort", resolved[0].port);
        }
        writeJson(out, 200, resp.toString());
    }

    private void handleDownloadFile(JSONObject body, OutputStream out) throws Exception {
        String peerKeyId = body.optString("peerKeyId", "");
        String[] hp = resolveHostPort(body, peerKeyId);
        String host = hp[0];
        int port = Integer.parseInt(hp[1]);
        boolean singleChunk = body.optBoolean("singleChunk", false) || body.has("offset");
        long offset = Math.max(0L, body.optLong("offset", 0L));
        String explicitPath = body.optString("path", "");
        String docIdParam = body.optString("docId", "");
        String relPathParam = body.optString("relPath", "");
        String encodedDocId = java.net.URLEncoder.encode(docIdParam, StandardCharsets.UTF_8.name());
        String encodedRelPath = java.net.URLEncoder.encode(relPathParam, StandardCharsets.UTF_8.name());
        long requestedLength = body.optLong("length", 1048576L);
        String singlePath = explicitPath;
        if (singlePath.isEmpty() && body.has("docId") && body.has("relPath")) {
            singlePath = "/lan/chunk?docId=" + encodedDocId + "&relPath=" + encodedRelPath
                    + "&offset=" + offset + "&length=" + requestedLength;
        }
        String destPath = body.optString("destPath", "");
        if (destPath.isEmpty()) destPath = body.optString("targetPath", "");
        String transferId = body.optString("transferId", "");
        long totalBytes = body.optLong("totalBytes", -1L);
        long expectedSize = body.optLong("expectedSize", totalBytes);
        String expectedSha256 = body.optString("expectedSha256", "").trim();

        boolean hasDocRel = !docIdParam.isEmpty() && !relPathParam.isEmpty();
        if (host.isEmpty() || port <= 0 || destPath.isEmpty() || (singleChunk ? singlePath.isEmpty() : (!hasDocRel && singlePath.isEmpty()))) {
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

        final TransferState transferState = state;
        final MessageDigest sha256Digest = expectedSha256.isEmpty() ? null : MessageDigest.getInstance("SHA-256");
        ai.learnharness.android.RuntimeService.acquireTransferLock(context);
        try (RandomAccessFile raf = new RandomAccessFile(dest, "rw")) {
            EndpointCandidate[] resolved = new EndpointCandidate[1];
            long fileWritten = 0L;
            if (singleChunk) {
                raf.seek(offset);
                OutputStream rafOut = createRafDigestStream(raf, sha256Digest, transferState);
                final String reqPath = singlePath;
                fileWritten = runWithEndpointFallback(host, port, peerKeyId,
                        (h, p) -> lanSyncClient.downloadChunkToStream(h, p, peerKeyId, reqPath, rafOut), resolved);
            } else {
                raf.setLength(0L);
                raf.seek(0L);
                long baseBytes = transferState != null ? transferState.bytesTransferred : 0L;
                if (expectedSize != 0L) {
                    final long chunkSize = 1048576L;
                    long chunkOffset = 0L;
                    String activeHost = host;
                    int activePort = port;
                    while (true) {
                        String chunkPath = hasDocRel
                                ? "/lan/chunk?docId=" + encodedDocId + "&relPath=" + encodedRelPath
                                        + "&offset=" + chunkOffset + "&length=" + chunkSize
                                : singlePath;
                        OutputStream rafOut = createRafDigestStream(raf, sha256Digest, null);
                        long chunkWritten = runWithEndpointFallback(activeHost, activePort, peerKeyId,
                                (h, p) -> lanSyncClient.downloadChunkToStream(h, p, peerKeyId, chunkPath, rafOut), resolved);
                        if (resolved[0] != null) {
                            activeHost = resolved[0].host;
                            activePort = resolved[0].port;
                        }
                        fileWritten += chunkWritten;
                        if (transferState != null) {
                            transferState.bytesTransferred = baseBytes + fileWritten;
                        }
                        if (chunkWritten == 0L || (expectedSize > 0L && fileWritten >= expectedSize) || chunkWritten < chunkSize) {
                            break;
                        }
                        chunkOffset += chunkWritten;
                    }
                }
                if (expectedSize >= 0L && fileWritten != expectedSize) {
                    throw new IOException("Size mismatch: expected " + expectedSize + ", got " + fileWritten);
                }
            }
            if (sha256Digest != null) {
                byte[] digest = sha256Digest.digest();
                StringBuilder hex = new StringBuilder(digest.length * 2);
                for (byte b : digest) {
                    hex.append(String.format("%02x", b & 0xff));
                }
                String actualSha256 = hex.toString();
                if (!actualSha256.equalsIgnoreCase(expectedSha256)) {
                    throw new IOException("SHA-256 mismatch: expected " + expectedSha256 + ", got " + actualSha256);
                }
            }
            if (state != null) {
                state.bytesTransferred = fileWritten;
                state.status = "completed";
            }
            String resolvedHost = resolved[0] != null ? resolved[0].host : host;
            int resolvedPort = resolved[0] != null ? resolved[0].port : port;
            JSONObject resp = new JSONObject();
            resp.put("ok", true);
            resp.put("bytesWritten", fileWritten);
            resp.put("bytesTransferred", fileWritten);
            resp.put("destPath", destPath);
            resp.put("resolvedHost", resolvedHost);
            resp.put("resolvedPort", resolvedPort);
            writeJson(out, 200, resp.toString());
        } catch (Exception e) {
            if (state != null) {
                state.status = "failed";
                state.error = e.getMessage();
            }
            throw e;
        } finally {
            ai.learnharness.android.RuntimeService.releaseTransferLock();
        }
    }

    private static OutputStream createRafDigestStream(RandomAccessFile raf, MessageDigest sha256Digest,
                                                      TransferState transferState) {
        return new OutputStream() {
            @Override
            public void write(int b) throws IOException {
                raf.write(b);
                if (sha256Digest != null) {
                    sha256Digest.update((byte) b);
                }
                if (transferState != null) {
                    transferState.bytesTransferred += 1;
                }
            }

            @Override
            public void write(byte[] b, int off, int len) throws IOException {
                raf.write(b, off, len);
                if (sha256Digest != null) {
                    sha256Digest.update(b, off, len);
                }
                if (transferState != null) {
                    transferState.bytesTransferred += len;
                }
            }
        };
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
