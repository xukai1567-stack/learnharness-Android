package ai.learnharness.android.lan;

import android.content.Context;
import android.os.Build;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.Enumeration;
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
        this.context = context.getApplicationContext();
        this.nodePort = nodePort;
        this.loopbackBearerToken = loopbackBearerToken;
        this.identityManager = new LanIdentityManager();
        this.pairingManager = new LanPairingManager(this.context);
        this.nsdManager = new LanNsdManager(this.context);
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

        String serviceName = "LearnHarness-" + Build.MODEL.replaceAll("[^a-zA-Z0-9-]", "");
        nsdManager.start(serviceName, boundPort, identityManager.getPeerKeyId());
    }

    public synchronized void stop() {
        running.set(false);
        nsdManager.stop();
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

    public String createPairingQrJson() throws Exception {
        identityManager.ensureIdentity();
        String host = findLanIpv4Address();
        if (host == null) {
            host = "127.0.0.1";
        }
        LanPairingManager.PairingPayload payload = pairingManager.createInvite(
                host, boundPort > 0 ? boundPort : 0, identityManager.getPeerKeyId(), Build.MODEL);
        return LanPairingManager.encodeQrPayload(payload);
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

            BufferedReader reader = new BufferedReader(
                    new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) {
                return;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeHttpResponse(s.getOutputStream(), 400, "{\"error\":\"bad_request\"}");
                return;
            }
            String method = parts[0];
            String path = parts[1];

            int contentLength = 0;
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim();
                    if ("Content-Length".equalsIgnoreCase(name)) {
                        try {
                            contentLength = Integer.parseInt(line.substring(colon + 1).trim());
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }

            if (paused.get()) {
                writeHttpResponse(s.getOutputStream(), 503, "{\"error\":\"lan_sync_paused\"}");
                return;
            }

            // Pairing endpoint: only consumes one-time token; never leaks library data.
            if ("POST".equalsIgnoreCase(method) && "/lan/pair".equals(path)) {
                byte[] body = readBody(reader, contentLength);
                JSONObject req = new JSONObject(new String(body, StandardCharsets.UTF_8));
                String token = req.optString("token", "");
                if (!pairingManager.consumeToken(token)) {
                    writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"invalid_or_expired_token\"}");
                    return;
                }
                pairingManager.addPairedPeer(peerKeyId);
                writeHttpResponse(s.getOutputStream(), 200, "{\"paired\":true}");
                return;
            }

            // Strict unpaired gate: never return book titles, courses, manifests, or reading positions.
            if (!pairingManager.isPaired(peerKeyId)) {
                writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"unpaired\"}");
                return;
            }

            // Only allow /api/lan/internal/* paths, no traversal.
            if (!path.startsWith(INTERNAL_PREFIX) || path.contains("..")) {
                writeHttpResponse(s.getOutputStream(), 403, "{\"error\":\"forbidden_path\"}");
                return;
            }

            byte[] body = readBody(reader, contentLength);
            forwardToLocalNode(method, path, body, s.getOutputStream());
        } catch (Throwable ignored) {
        }
    }

    private void forwardToLocalNode(String method, String path, byte[] body, OutputStream clientOut)
            throws IOException {
        URL url = new URL("http://127.0.0.1:" + nodePort + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(15000);
        // Loopback Bearer Token only; never forward Cookies.
        conn.setRequestProperty("Authorization", "Bearer " + loopbackBearerToken);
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

    private static byte[] readBody(BufferedReader reader, int contentLength) throws IOException {
        if (contentLength <= 0 || contentLength > 1024 * 1024) {
            return new byte[0];
        }
        char[] chars = new char[contentLength];
        int read = 0;
        while (read < contentLength) {
            int n = reader.read(chars, read, contentLength - read);
            if (n < 0) break;
            read += n;
        }
        return new String(chars, 0, read).getBytes(StandardCharsets.UTF_8);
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
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            for (NetworkInterface iface : Collections.list(ifaces)) {
                if (!iface.isUp() || iface.isLoopback()) continue;
                for (InetAddress addr : Collections.list(iface.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }
}
