package ai.learnharness.android.lan;

import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

public class LanProtocolUnitTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void pairingToken_expiresAfter120s_andRejectsReplay() {
        AtomicLong now = new AtomicLong(1_000_000L);
        LanPairingManager mgr = new LanPairingManager(null, now::get);

        LanPairingManager.PairingPayload invite = mgr.createInvite("192.168.1.10", 8443, "abc123", "Pixel");
        assertTrue(mgr.hasActiveInvite());

        // First consumption succeeds
        assertTrue(mgr.consumeToken(invite.token));
        // Replay fails
        assertFalse(mgr.consumeToken(invite.token));

        // Expired token fails
        LanPairingManager.PairingPayload invite2 = mgr.createInvite("192.168.1.10", 8443, "abc123", "Pixel");
        now.addAndGet(LanPairingManager.INVITE_TTL_MS + 1L);
        assertFalse(mgr.consumeToken(invite2.token));
        assertFalse(mgr.hasActiveInvite());
    }

    @Test
    public void peerKeyId_isStableSha256Hex() throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair kp = kpg.generateKeyPair();

        String id1 = LanIdentityManager.computePeerKeyId(kp.getPublic());
        String id2 = LanIdentityManager.computePeerKeyId(kp.getPublic());
        assertEquals(64, id1.length());
        assertEquals(id1, id2);
    }

    @Test
    public void streamTransfer_verifiesChunkSha256_andRejectsCorruptedChunk() throws Exception {
        Path staging = tempFolder.newFolder("staging").toPath();
        Path target = tempFolder.newFolder("target").toPath();
        LanStreamTransfer transfer = new LanStreamTransfer(staging, target);

        byte[] data = new byte[LanStreamTransfer.CHUNK_SIZE_BYTES + 128];
        for (int i = 0; i < data.length; i++) {
            data[i] = (byte) (i & 0xFF);
        }
        String fileSha = LanStreamTransfer.sha256Hex(data, 0, data.length);
        LanStreamTransfer.TransferSession session = transfer.openReceiveSession(
                "tx-1", "books/sample.epub", data.length, fileSha);

        // Corrupted chunk must be rejected
        byte[] chunk0 = new byte[LanStreamTransfer.CHUNK_SIZE_BYTES];
        System.arraycopy(data, 0, chunk0, 0, chunk0.length);
        String goodSha0 = LanStreamTransfer.sha256Hex(chunk0, 0, chunk0.length);
        byte[] badChunk0 = chunk0.clone();
        badChunk0[0] ^= 0xFF;
        try {
            transfer.receiveChunk(session, 0, badChunk0, badChunk0.length, goodSha0);
            fail("Expected corrupted chunk to be rejected");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("SHA-256"));
        }

        // Valid chunks succeed and commit atomically
        transfer.receiveChunk(session, 0, chunk0, chunk0.length, goodSha0);
        byte[] chunk1 = new byte[128];
        System.arraycopy(data, LanStreamTransfer.CHUNK_SIZE_BYTES, chunk1, 0, 128);
        String goodSha1 = LanStreamTransfer.sha256Hex(chunk1, 0, chunk1.length);
        transfer.receiveChunk(session, 1, chunk1, chunk1.length, goodSha1);

        transfer.commitSession(session);
        assertTrue(Files.exists(target.resolve("books/sample.epub")));
        assertFalse(Files.exists(session.stagingFile));
    }

    @Test
    public void streamTransfer_resumeSkipsAlreadyVerifiedChunks() throws Exception {
        Path staging = tempFolder.newFolder("staging-resume").toPath();
        Path target = tempFolder.newFolder("target-resume").toPath();
        LanStreamTransfer transfer = new LanStreamTransfer(staging, target);

        Path src = tempFolder.newFile("source.bin").toPath();
        byte[] data = new byte[LanStreamTransfer.CHUNK_SIZE_BYTES * 2 + 10];
        Files.write(src, data);

        BitSet verified = new BitSet(3);
        verified.set(0); // Chunk 0 already verified
        List<Integer> sentIndices = new ArrayList<>();
        int sent = transfer.sendFile(src, verified, (idx, buf, len, sha) -> sentIndices.add(idx));

        assertEquals(2, sent);
        assertEquals(List.of(1, 2), sentIndices);
    }

    @Test
    public void streamTransfer_rejectsPathTraversalAndSymlinks() throws Exception {
        Path staging = tempFolder.newFolder("staging-sec").toPath();
        Path target = tempFolder.newFolder("target-sec").toPath();
        LanStreamTransfer transfer = new LanStreamTransfer(staging, target);

        try {
            transfer.resolveSafeTargetPath("../escape.txt");
            fail("Expected path traversal to be rejected");
        } catch (SecurityException expected) {
        }

        try {
            transfer.resolveSafeTargetPath("/abs/path.txt");
            fail("Expected absolute path to be rejected");
        } catch (SecurityException expected) {
        }

        Path realFile = tempFolder.newFile("real.txt").toPath();
        Path symlink = target.resolve("link.txt");
        Files.createSymbolicLink(symlink, realFile);
        try {
            transfer.resolveSafeTargetPath("link.txt");
            fail("Expected symlink to be rejected");
        } catch (SecurityException expected) {
        }
    }

    @Test
    public void testReadExactBytesUtf8Chinese() throws Exception {
        String json = "{\"title\":\"三体·地球往事\",\"note\":\"中文UTF-8精确字节读取测试\"}";
        byte[] bodyBytes = json.getBytes(StandardCharsets.UTF_8);
        String rawRequest = "POST /lan/pair HTTP/1.1\r\n"
                + "Host: 127.0.0.1\r\n"
                + "Content-Length: " + bodyBytes.length + "\r\n\r\n";
        byte[] headerBytes = rawRequest.getBytes(StandardCharsets.US_ASCII);
        byte[] full = new byte[headerBytes.length + bodyBytes.length];
        System.arraycopy(headerBytes, 0, full, 0, headerBytes.length);
        System.arraycopy(bodyBytes, 0, full, headerBytes.length, bodyBytes.length);

        ByteArrayInputStream in = new ByteArrayInputStream(full);
        String headers = LanSyncService.readHttpHeaders(in);
        assertTrue(headers.contains("Content-Length: " + bodyBytes.length));
        byte[] readBody = LanSyncService.readExactBytes(in, bodyBytes.length);
        assertEquals(json, new String(readBody, StandardCharsets.UTF_8));
    }

    @Test
    public void testInterfaceAndPrivateIpv4Filtering() throws Exception {
        assertTrue(LanSyncService.isPreferredInterface("wlan0"));
        assertTrue(LanSyncService.isPreferredInterface("ap0"));
        assertTrue(LanSyncService.isPreferredInterface("swlan0"));
        assertTrue(LanSyncService.isPreferredInterface("softap0"));
        assertFalse(LanSyncService.isPreferredInterface("rmnet_data0"));

        assertTrue(LanSyncService.isBlockedInterface("rmnet_data0"));
        assertTrue(LanSyncService.isBlockedInterface("ccmni0"));
        assertTrue(LanSyncService.isBlockedInterface("tun0"));
        assertTrue(LanSyncService.isBlockedInterface("ppp0"));
        assertFalse(LanSyncService.isBlockedInterface("wlan0"));

        assertTrue(LanSyncService.isPrivateIpv4("192.168.1.25"));
        assertTrue(LanSyncService.isPrivateIpv4("10.0.0.5"));
        assertTrue(LanSyncService.isPrivateIpv4("172.16.0.1"));
        assertTrue(LanSyncService.isPrivateIpv4("172.31.255.254"));
        assertFalse(LanSyncService.isPrivateIpv4("172.32.0.1"));
        assertFalse(LanSyncService.isPrivateIpv4("8.8.8.8"));

        LanPairingManager.PairingPayload payload = new LanPairingManager.PairingPayload(
                1, "192.168.1.10", Arrays.asList("192.168.1.10", "10.0.0.2"),
                8443, "peerA", "tok123", "PhoneA", 9999999999999L);
        assertEquals("192.168.1.10", payload.host);
        assertEquals(2, payload.candidates.size());
        assertEquals("10.0.0.2", payload.candidates.get(1));
    }

    @Test
    public void testLoopbackMutualTlsPairPingAndChunkStream() throws Exception {
        LanIdentityManager idA = generateTestIdentity("peerA");
        LanIdentityManager idB = generateTestIdentity("peerB");
        LanPairingManager pmA = new LanPairingManager(null, System::currentTimeMillis);
        LanPairingManager pmB = new LanPairingManager(null, System::currentTimeMillis);

        byte[] expectedChunk = new byte[4096];
        for (int i = 0; i < expectedChunk.length; i++) {
            expectedChunk[i] = (byte) (i & 0xFF);
        }

        AtomicReference<String> pairedHeaderPeerKey = new AtomicReference<>();
        ServerSocket mockNode = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
        Thread nodeThread = new Thread(() -> {
            while (!mockNode.isClosed()) {
                try (Socket s = mockNode.accept()) {
                    InputStream in = s.getInputStream();
                    String hdr = LanSyncService.readHttpHeaders(in);
                    String firstLine = hdr.split("\r\n")[0];
                    if (firstLine.startsWith("POST /api/lan/internal/peer-paired")) {
                        for (String line : hdr.split("\r\n")) {
                            if (line.toLowerCase().startsWith("x-lan-peer-key-id:")) {
                                pairedHeaderPeerKey.set(line.substring(line.indexOf(':') + 1).trim());
                            }
                        }
                        byte[] ok = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
                        String resp = "HTTP/1.1 200 OK\r\nContent-Length: " + ok.length + "\r\nConnection: close\r\n\r\n";
                        OutputStream out = s.getOutputStream();
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(ok);
                        out.flush();
                    } else if (firstLine.startsWith("GET /api/lan/internal/chunk")) {
                        String resp = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: "
                                + expectedChunk.length + "\r\nConnection: close\r\n\r\n";
                        OutputStream out = s.getOutputStream();
                        out.write(resp.getBytes(StandardCharsets.US_ASCII));
                        out.write(expectedChunk);
                        out.flush();
                    }
                } catch (Exception ignored) {
                }
            }
        });
        nodeThread.setDaemon(true);
        nodeThread.start();

        LanSyncService serviceA = new LanSyncService(idA, pmA, null, mockNode.getLocalPort(), "loopback-secret");
        try {
            serviceA.start(0);
            int portA = serviceA.getBoundPort();
            assertTrue(portA > 0);

            pmA.addPairedPeer(idB.getPeerKeyId());
            pmB.addPairedPeer(idA.getPeerKeyId());

            LanSyncClient clientB = new LanSyncClient(idB, pmB);
            ByteArrayOutputStream chunkOut = new ByteArrayOutputStream();
            long written = clientB.downloadChunkToStream(
                    "127.0.0.1", portA, idA.getPeerKeyId(), "/lan/chunk?bookId=b1&index=0", chunkOut);
            assertEquals(expectedChunk.length, written);
            assertArrayEquals(expectedChunk, chunkOut.toByteArray());
        } finally {
            serviceA.stop();
            mockNode.close();
        }
    }

    @Test
    public void testMultiChunkOffsetWriteAndFullFileSha256() throws Exception {
        int totalSize = 2 * 1024 * 1024 + 512 * 1024; // 2.5 MiB (> 2 MiB)
        byte[] expected = new byte[totalSize];
        for (int i = 0; i < totalSize; i++) {
            expected[i] = (byte) ((i * 31 + 7) & 0xFF);
        }
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        byte[] expectedDigest = md.digest(expected);

        File dest = new File(tempFolder.getRoot(), "multi-chunk-2.5mb.bin");
        int chunkSize = 1024 * 1024; // 1 MiB
        // Write chunks out of order by offset to ensure seek(offset) never overwrites earlier chunks
        int[] offsets = new int[]{2 * chunkSize, 0, chunkSize};
        for (int offset : offsets) {
            int len = Math.min(chunkSize, totalSize - offset);
            try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(dest, "rw")) {
                raf.seek(offset);
                raf.write(expected, offset, len);
            }
        }

        assertEquals(totalSize, dest.length());
        byte[] actual = Files.readAllBytes(dest.toPath());
        byte[] actualDigest = java.security.MessageDigest.getInstance("SHA-256").digest(actual);
        assertArrayEquals(expectedDigest, actualDigest);
    }

    private LanIdentityManager generateTestIdentity(String alias) throws Exception {
        File ksFile = new File(tempFolder.getRoot(), alias + ".p12");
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
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (InputStream fis = Files.newInputStream(ksFile.toPath())) {
            ks.load(fis, "changeit".toCharArray());
        }
        PrivateKey pk = (PrivateKey) ks.getKey(alias, "changeit".toCharArray());
        X509Certificate cert = (X509Certificate) ks.getCertificate(alias);
        return new LanIdentityManager(pk, cert);
    }
}
