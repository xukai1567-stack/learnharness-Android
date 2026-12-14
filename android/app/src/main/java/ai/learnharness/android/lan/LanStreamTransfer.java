package ai.learnharness.android.lan;

import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.BitSet;

/**
 * 1 MiB chunked streaming transfer engine with per-chunk and whole-file SHA-256 verification,
 * disk-space check, path-traversal & symlink rejection, size limits, private staging,
 * bitmap-backed resume (never re-sending verified chunks), atomic commit, and cleanup on failure.
 */
public final class LanStreamTransfer {
    public static final int CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MiB
    public static final long MAX_FILE_SIZE_BYTES = 2L * 1024L * 1024L * 1024L; // 2 GiB
    public static final long MIN_FREE_SPACE_MARGIN_BYTES = 16L * 1024L * 1024L; // 16 MiB

    public interface ChunkSender {
        void sendChunk(int chunkIndex, byte[] data, int length, String chunkSha256) throws IOException;
    }

    public static final class TransferSession {
        public final String transferId;
        public final Path stagingFile;
        public final Path bitmapFile;
        public final Path targetFile;
        public final long totalSize;
        public final int totalChunks;
        public final String expectedFileSha256;
        public final BitSet verifiedChunks;

        TransferSession(String transferId, Path stagingFile, Path bitmapFile, Path targetFile,
                        long totalSize, int totalChunks, String expectedFileSha256, BitSet verifiedChunks) {
            this.transferId = transferId;
            this.stagingFile = stagingFile;
            this.bitmapFile = bitmapFile;
            this.targetFile = targetFile;
            this.totalSize = totalSize;
            this.totalChunks = totalChunks;
            this.expectedFileSha256 = expectedFileSha256;
            this.verifiedChunks = verifiedChunks;
        }
    }

    private final Path stagingDir;
    private final Path targetRootDir;

    public LanStreamTransfer(Path stagingDir, Path targetRootDir) throws IOException {
        this.stagingDir = stagingDir.toAbsolutePath().normalize();
        this.targetRootDir = targetRootDir.toAbsolutePath().normalize();
        Files.createDirectories(this.stagingDir);
        Files.createDirectories(this.targetRootDir);
    }

    /**
     * Validates a relative path against traversal, absolute paths, and symlinks.
     */
    public Path resolveSafeTargetPath(String relativePath) throws IOException {
        if (relativePath == null || relativePath.trim().isEmpty()) {
            throw new SecurityException("Empty target path");
        }
        if (relativePath.startsWith("/") || relativePath.startsWith("\\") || relativePath.contains("\0")) {
            throw new SecurityException("Absolute or null-byte path rejected: " + relativePath);
        }
        Path candidate = targetRootDir.resolve(relativePath).normalize();
        if (!candidate.startsWith(targetRootDir) || candidate.equals(targetRootDir)) {
            throw new SecurityException("Path traversal rejected: " + relativePath);
        }
        // Reject symlinks anywhere along the existing path segments.
        Path cur = targetRootDir;
        Path rel = targetRootDir.relativize(candidate);
        for (Path part : rel) {
            cur = cur.resolve(part);
            if (Files.exists(cur) && Files.isSymbolicLink(cur)) {
                throw new SecurityException("Symlink rejected: " + cur);
            }
        }
        return candidate;
    }

    public TransferSession openReceiveSession(String transferId, String relativeTargetPath,
                                              long totalSize, String expectedFileSha256) throws IOException {
        if (totalSize < 0 || totalSize > MAX_FILE_SIZE_BYTES) {
            throw new IOException("File size out of bounds: " + totalSize);
        }
        Path targetFile = resolveSafeTargetPath(relativeTargetPath);
        long usable = stagingDir.toFile().getUsableSpace();
        if (usable < totalSize + MIN_FREE_SPACE_MARGIN_BYTES) {
            throw new IOException("Insufficient disk space: usable=" + usable + ", required=" + totalSize);
        }

        String safeId = transferId.replaceAll("[^a-zA-Z0-9._-]", "_");
        Path stagingFile = stagingDir.resolve(safeId + ".part");
        Path bitmapFile = stagingDir.resolve(safeId + ".bitmap");
        int totalChunks = totalSize == 0 ? 0 : (int) ((totalSize + CHUNK_SIZE_BYTES - 1) / CHUNK_SIZE_BYTES);

        BitSet verified = loadBitmap(bitmapFile, totalChunks);
        try (RandomAccessFile raf = new RandomAccessFile(stagingFile.toFile(), "rw")) {
            raf.setLength(totalSize);
        }
        return new TransferSession(safeId, stagingFile, bitmapFile, targetFile,
                totalSize, totalChunks, expectedFileSha256, verified);
    }

    public void receiveChunk(TransferSession session, int chunkIndex, byte[] data, int length,
                             String expectedChunkSha256) throws IOException {
        if (chunkIndex < 0 || chunkIndex >= session.totalChunks) {
            throw new IOException("Invalid chunk index: " + chunkIndex);
        }
        if (length <= 0 || length > CHUNK_SIZE_BYTES) {
            throw new IOException("Invalid chunk length: " + length);
        }
        String actualSha = sha256Hex(data, 0, length);
        if (!actualSha.equalsIgnoreCase(expectedChunkSha256)) {
            throw new IOException("Chunk SHA-256 mismatch at index " + chunkIndex);
        }
        long offset = (long) chunkIndex * CHUNK_SIZE_BYTES;
        try (RandomAccessFile raf = new RandomAccessFile(session.stagingFile.toFile(), "rw")) {
            raf.seek(offset);
            raf.write(data, 0, length);
        }
        session.verifiedChunks.set(chunkIndex);
        saveBitmap(session.bitmapFile, session.verifiedChunks, session.totalChunks);
    }

    public void commitSession(TransferSession session) throws IOException {
        if (session.verifiedChunks.cardinality() != session.totalChunks) {
            throw new IOException("Cannot commit incomplete transfer: "
                    + session.verifiedChunks.cardinality() + "/" + session.totalChunks);
        }
        String actualFileSha = sha256FileHex(session.stagingFile);
        if (session.expectedFileSha256 != null && !session.expectedFileSha256.isEmpty()
                && !actualFileSha.equalsIgnoreCase(session.expectedFileSha256)) {
            abortSession(session);
            throw new IOException("Whole-file SHA-256 mismatch");
        }
        Path parent = session.targetFile.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        try {
            Files.move(session.stagingFile, session.targetFile,
                    StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException atomicUnsupported) {
            Files.move(session.stagingFile, session.targetFile, StandardCopyOption.REPLACE_EXISTING);
        }
        Files.deleteIfExists(session.bitmapFile);
    }

    public void abortSession(TransferSession session) {
        if (session == null) {
            return;
        }
        try {
            Files.deleteIfExists(session.stagingFile);
        } catch (IOException ignored) {
        }
        try {
            Files.deleteIfExists(session.bitmapFile);
        } catch (IOException ignored) {
        }
    }

    /**
     * Streams a local file in 1 MiB chunks, skipping any chunk already marked true in verifiedChunks.
     */
    public int sendFile(Path sourceFile, BitSet alreadyVerified, ChunkSender sender) throws IOException {
        if (Files.isSymbolicLink(sourceFile)) {
            throw new SecurityException("Refusing to send symlink: " + sourceFile);
        }
        long size = Files.size(sourceFile);
        if (size > MAX_FILE_SIZE_BYTES) {
            throw new IOException("File exceeds max transfer size: " + size);
        }
        int totalChunks = size == 0 ? 0 : (int) ((size + CHUNK_SIZE_BYTES - 1) / CHUNK_SIZE_BYTES);
        int sentCount = 0;
        byte[] buf = new byte[CHUNK_SIZE_BYTES];
        try (InputStream in = Files.newInputStream(sourceFile)) {
            for (int idx = 0; idx < totalChunks; idx++) {
                int read = readFully(in, buf, CHUNK_SIZE_BYTES);
                if (read <= 0) {
                    break;
                }
                if (alreadyVerified != null && alreadyVerified.get(idx)) {
                    continue;
                }
                String chunkSha = sha256Hex(buf, 0, read);
                sender.sendChunk(idx, buf, read, chunkSha);
                sentCount++;
            }
        }
        return sentCount;
    }

    private static int readFully(InputStream in, byte[] buf, int maxLen) throws IOException {
        int total = 0;
        while (total < maxLen) {
            int n = in.read(buf, total, maxLen - total);
            if (n < 0) {
                break;
            }
            total += n;
        }
        return total;
    }

    private static BitSet loadBitmap(Path bitmapFile, int totalChunks) throws IOException {
        BitSet bs = new BitSet(totalChunks);
        if (Files.exists(bitmapFile)) {
            byte[] raw = Files.readAllBytes(bitmapFile);
            BitSet loaded = BitSet.valueOf(raw);
            bs.or(loaded);
        }
        return bs;
    }

    private static void saveBitmap(Path bitmapFile, BitSet bs, int totalChunks) throws IOException {
        Files.write(bitmapFile, bs.toByteArray());
    }

    public static String sha256Hex(byte[] data, int offset, int length) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            md.update(data, offset, length);
            return toHex(md.digest());
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    public static String sha256FileHex(Path file) throws IOException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            try (InputStream in = Files.newInputStream(file)) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    md.update(buf, 0, n);
                }
            }
            return toHex(md.digest());
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static String toHex(byte[] digest) {
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }
}
