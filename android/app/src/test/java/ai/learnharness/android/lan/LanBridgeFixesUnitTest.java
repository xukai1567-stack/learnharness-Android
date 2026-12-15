package ai.learnharness.android.lan;

import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class LanBridgeFixesUnitTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void readExactBytes_acceptsPayloadOver4MiB() throws Exception {
        int size = 5 * 1024 * 1024;
        byte[] payload = new byte[size];
        for (int i = 0; i < size; i += 4096) {
            payload[i] = (byte) (i & 0xff);
        }
        byte[] actual = LanSyncService.readExactBytes(new ByteArrayInputStream(payload), size);
        assertEquals(size, actual.length);
        assertArrayEquals(payload, actual);
    }

    @Test
    public void multiChunkDownload_2_5MiB_verifiesSha256() throws Exception {
        final int totalSize = (2 * 1024 * 1024) + (512 * 1024); // 2.5 MiB
        final byte[] expectedData = new byte[totalSize];
        for (int i = 0; i < totalSize; i++) {
            expectedData[i] = (byte) ((i * 31 + 7) & 0xff);
        }
        String expectedSha256 = sha256Hex(expectedData);

        final AtomicBoolean mockRunning = new AtomicBoolean(true);
        final ServerSocket mockNode = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        Thread mockThread = new Thread(() -> {
            while (mockRunning.get()) {
                try (Socket client = mockNode.accept()) {
                    String headers = LanSyncService.readHttpHeaders(client.getInputStream());
                    if (headers == null || headers.isEmpty()) continue;
                    String firstLine = headers.split("\r\n")[0];
                    String path = firstLine.split(" ")[1];
                    int q = path.indexOf('?');
                    String query = q >= 0 ? path.substring(q + 1) : "";
                    int offset = parseQueryInt(query, "offset", 0);
                    int length = parseQueryInt(query, "length", 1048576);
                    int start = Math.max(0, Math.min(offset, totalSize));
                    int end = Math.max(start, Math.min(start + length, totalSize));
                    byte[] slice = Arrays.copyOfRange(expectedData, start, end);
                    OutputStream os = client.getOutputStream();
                    String respHeader = "HTTP/1.1 200 OK\r\n"
                            + "Content-Type: application/octet-stream\r\n"
                            + "Content-Length: " + slice.length + "\r\n"
                            + "Connection: close\r\n\r\n";
                    os.write(respHeader.getBytes(StandardCharsets.US_ASCII));
                    os.write(slice);
                    os.flush();
                } catch (Exception ignored) {
                }
            }
        });
        mockThread.setDaemon(true);
        mockThread.start();

        LanIdentityManager peerId = createIdentity(tempFolder.newFile("peer.p12"), "peer");
        LanIdentityManager clientId = createIdentity(tempFolder.newFile("client.p12"), "client");

        LanPairingManager peerPairing = new LanPairingManager(null, System::currentTimeMillis);
        LanPairingManager clientPairing = new LanPairingManager(null, System::currentTimeMillis);
        peerPairing.addPairedPeer(clientId.getPeerKeyId());
        clientPairing.addPairedPeer(peerId.getPeerKeyId());

        LanSyncService peerService = new LanSyncService(
                peerId, peerPairing, null, mockNode.getLocalPort(), "node-token");
        LanSyncService clientService = new LanSyncService(
                clientId, clientPairing, null, 0, "node-token");
        LanLoopbackBridge bridge = new LanLoopbackBridge(clientService, "bridge-token");

        try {
            peerService.start(0);
            clientService.start(0);
            bridge.start();

            LanSyncClient client = new LanSyncClient(clientId, clientPairing);
            File destFile = new File(tempFolder.getRoot(), "downloaded-2.5mb.bin");
            MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
            long fileWritten = 0L;
            final long chunkSize = 1048576L;
            try (OutputStream fileOut = Files.newOutputStream(destFile.toPath())) {
                long chunkOffset = 0L;
                while (true) {
                    String path = "/lan/chunk?docId=doc-1&relPath=big.bin&offset=" + chunkOffset + "&length=" + chunkSize;
                    ByteArrayOutputStream chunkBuf = new ByteArrayOutputStream();
                    long chunkWritten = client.downloadChunkToStream(
                            "127.0.0.1", peerService.getBoundPort(), peerId.getPeerKeyId(), path, chunkBuf);
                    byte[] bytes = chunkBuf.toByteArray();
                    fileOut.write(bytes);
                    sha256.update(bytes);
                    fileWritten += chunkWritten;
                    if (chunkWritten == 0L || fileWritten >= totalSize || chunkWritten < chunkSize) {
                        break;
                    }
                    chunkOffset += chunkWritten;
                }
            }
            assertEquals(totalSize, fileWritten);
            assertEquals(expectedSha256, bytesToHex(sha256.digest()));
            assertArrayEquals(expectedData, Files.readAllBytes(destFile.toPath()));
        } finally {
            mockRunning.set(false);
            try { mockNode.close(); } catch (Exception ignored) {}
            bridge.stop();
            clientService.stop();
            peerService.stop();
        }
    }

    @Test
    public void portFallback_fromDeadPortTo43872_returnsResolvedPort() throws Exception {
        int deadPort;
        try (ServerSocket s = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            deadPort = s.getLocalPort();
        }

        LanIdentityManager peerId = createIdentity(tempFolder.newFile("peer-fb.p12"), "peer-fb");
        LanIdentityManager clientId = createIdentity(tempFolder.newFile("client-fb.p12"), "client-fb");

        LanPairingManager peerPairing = new LanPairingManager(null, System::currentTimeMillis);
        LanPairingManager clientPairing = new LanPairingManager(null, System::currentTimeMillis);
        peerPairing.addPairedPeer(clientId.getPeerKeyId());
        clientPairing.addPairedPeer(peerId.getPeerKeyId());

        LanSyncService peerService = new LanSyncService(
                peerId, peerPairing, null, 0, "node-token");
        LanSyncService clientService = new LanSyncService(
                clientId, clientPairing, null, 0, "node-token");
        LanLoopbackBridge bridge = new LanLoopbackBridge(clientService, "bridge-token");

        try {
            peerService.start(43872);
            clientService.start(0);
            bridge.start();

            LanSyncClient client = new LanSyncClient(clientId, clientPairing);
            int resolvedPort = -1;
            int[] candidates = new int[]{deadPort, 43872};
            for (int candidatePort : candidates) {
                try {
                    LanSyncClient.HttpResponse resp = client.sendRequest(
                            "127.0.0.1", candidatePort, peerId.getPeerKeyId(), false,
                            "GET", "/lan/forbidden-test", null, 4_000);
                    if (resp.status > 0) {
                        resolvedPort = candidatePort;
                        break;
                    }
                } catch (java.io.IOException ignored) {
                }
            }
            assertEquals(43872, resolvedPort);
        } finally {
            bridge.stop();
            clientService.stop();
            peerService.stop();
        }
    }

    private static LanIdentityManager createIdentity(File ksFile, String alias) throws Exception {
        if (ksFile.exists()) {
            ksFile.delete();
        }
        String keytool = System.getProperty("java.home") + File.separator + "bin" + File.separator + "keytool";
        Process p = new ProcessBuilder(
                keytool, "-genkeypair",
                "-alias", alias,
                "-keyalg", "EC",
                "-groupname", "secp256r1",
                "-sigalg", "SHA256withECDSA",
                "-dname", "CN=" + alias,
                "-validity", "365",
                "-storetype", "PKCS12",
                "-keystore", ksFile.getAbsolutePath(),
                "-storepass", "changeit",
                "-keypass", "changeit"
        ).redirectErrorStream(true).start();
        int exit = p.waitFor();
        assertEquals("keytool failed", 0, exit);
        java.security.KeyStore ks = java.security.KeyStore.getInstance("PKCS12");
        try (InputStream fis = Files.newInputStream(ksFile.toPath())) {
            ks.load(fis, "changeit".toCharArray());
        }
        java.security.PrivateKey pk = (java.security.PrivateKey) ks.getKey(alias, "changeit".toCharArray());
        X509Certificate cert = (X509Certificate) ks.getCertificate(alias);
        return new LanIdentityManager(pk, cert);
    }

    private static String postBridge(int port, String token, String path, String body) throws Exception {
        URL url = new URL("http://127.0.0.1:" + port + path);
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        conn.setDoOutput(true);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(body.getBytes(StandardCharsets.UTF_8));
        }
        int status = conn.getResponseCode();
        InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) {
            baos.write(buf, 0, n);
        }
        return baos.toString(StandardCharsets.UTF_8.name());
    }

    private static int parseQueryInt(String query, String key, int fallback) {
        if (query == null) return fallback;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && pair.substring(0, eq).equals(key)) {
                try {
                    return Integer.parseInt(pair.substring(eq + 1));
                } catch (NumberFormatException ignored) {
                    return fallback;
                }
            }
        }
        return fallback;
    }

    private static String sha256Hex(byte[] data) throws Exception {
        return bytesToHex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    private static String bytesToHex(byte[] digest) {
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format("%02x", b & 0xff));
        }
        return sb.toString();
    }
}
