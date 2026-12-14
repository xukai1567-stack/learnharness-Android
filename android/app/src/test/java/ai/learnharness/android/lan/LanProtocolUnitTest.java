package ai.learnharness.android.lan;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.spec.ECGenParameterSpec;
import java.util.ArrayList;
import java.util.BitSet;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;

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
}
