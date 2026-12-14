package ai.learnharness.android;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;
import static org.junit.Assert.*;

public class ShareIntakeTest {
    @Test
    public void classifyShareKindDetectsPdfByMimeOrExtension() {
        assertEquals(
            ShareIntake.KIND_PDF,
            ShareIntake.classifyShareKind(
                Collections.singletonList("application/pdf"),
                Collections.singletonList("lecture"),
                null
            )
        );
        assertEquals(
            ShareIntake.KIND_PDF,
            ShareIntake.classifyShareKind(
                Collections.singletonList("application/octet-stream"),
                Collections.singletonList("高等数学第一章.PDF"),
                ""
            )
        );
    }

    @Test
    public void classifyShareKindDetectsImagesByMimeOrExtension() {
        assertEquals(
            ShareIntake.KIND_IMAGES,
            ShareIntake.classifyShareKind(
                Arrays.asList("image/jpeg", "image/png"),
                Arrays.asList("img1", "img2"),
                null
            )
        );
        assertEquals(
            ShareIntake.KIND_IMAGES,
            ShareIntake.classifyShareKind(
                Arrays.asList(null, "application/octet-stream"),
                Arrays.asList("photo.webp", "schedule.JPG"),
                ""
            )
        );
    }

    @Test
    public void classifyShareKindDetectsPlainTextAndRejectsEmpty() {
        assertEquals(
            ShareIntake.KIND_TEXT,
            ShareIntake.classifyShareKind(
                Collections.emptyList(),
                Collections.emptyList(),
                "https://example.com/lecture-notes"
            )
        );
        assertNull(
            ShareIntake.classifyShareKind(
                Collections.emptyList(),
                Collections.emptyList(),
                "   \n\t  "
            )
        );
        assertNull(
            ShareIntake.classifyShareKind(
                Collections.singletonList("application/zip"),
                Collections.singletonList("archive.zip"),
                null
            )
        );
    }

    @Test
    public void sanitizeFileNameRemovesTraversalAndUnsafeChars() {
        assertEquals("lecture.pdf", ShareIntake.sanitizeFileName("../../etc/lecture.pdf", "shared-1.pdf"));
        assertEquals("notes.pdf", ShareIntake.sanitizeFileName("C:\\Users\\test\\notes.pdf", "shared-1.pdf"));
        assertEquals("a.b.pdf", ShareIntake.sanitizeFileName("..a..b..pdf", "shared-1.pdf"));
        assertEquals("微积分_讲义_1_.pdf", ShareIntake.sanitizeFileName("微积分:讲义*1?.pdf", "shared-1.pdf"));
        assertEquals("shared-1.pdf", ShareIntake.sanitizeFileName("...", "shared-1.pdf"));
        assertEquals("shared-1.jpg", ShareIntake.sanitizeFileName(null, "shared-1.jpg"));
        assertEquals("shared-1.jpg", ShareIntake.sanitizeFileName("   ", "shared-1.jpg"));
        assertEquals("clean_name.png", ShareIntake.sanitizeFileName("clean\nname.png", "shared-1.png"));
    }

    @Test
    public void sanitizeFileNameTruncatesLongNamesPreservingExtension() {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 160; i++) sb.append('a');
        sb.append(".pdf");
        String result = ShareIntake.sanitizeFileName(sb.toString(), "shared-1.pdf");
        assertTrue(result.length() <= 120);
        assertTrue(result.endsWith(".pdf"));
    }

    @Test
    public void serializeManifestJsonEscapesSpecialCharsAndQuotes() {
        ShareIntake.ShareManifest manifest = new ShareIntake.ShareManifest(
            "AbC123_xyz-9",
            ShareIntake.KIND_TEXT,
            "2026-12-14T03:20:00Z",
            "Title: \"Linear Algebra\"\nLine2\t\\path\u0007",
            Collections.emptyList()
        );
        String json = ShareIntake.serializeManifestJson(manifest);
        assertTrue(json.contains("\"id\": \"AbC123_xyz-9\""));
        assertTrue(json.contains("\"kind\": \"text\""));
        assertTrue(json.contains("\"createdAt\": \"2026-12-14T03:20:00Z\""));
        assertTrue(json.contains("\"text\": \"Title: \\\"Linear Algebra\\\"\\nLine2\\t\\\\path\\u0007\""));
        assertTrue(json.contains("\"files\": []"));
    }

    @Test
    public void serializeManifestJsonHandlesEmptyTextAndMultipleFiles() {
        List<ShareIntake.SharedFileEntry> files = Arrays.asList(
            new ShareIntake.SharedFileEntry("photo 1.jpg", "image/jpeg", 102400L, "files/0-photo 1.jpg"),
            new ShareIntake.SharedFileEntry("考试安排.png", "image/png", 204800L, "files/1-考试安排.png")
        );
        ShareIntake.ShareManifest manifest = new ShareIntake.ShareManifest(
            "batch9876543210",
            ShareIntake.KIND_IMAGES,
            "2026-12-14T03:25:00Z",
            null,
            files
        );
        String json = ShareIntake.serializeManifestJson(manifest);
        assertTrue(json.contains("\"text\": \"\""));
        assertTrue(json.contains("\"name\": \"photo 1.jpg\""));
        assertTrue(json.contains("\"mimeType\": \"image/jpeg\""));
        assertTrue(json.contains("\"size\": 102400"));
        assertTrue(json.contains("\"relPath\": \"files/0-photo 1.jpg\""));
        assertTrue(json.contains("\"name\": \"考试安排.png\""));
        assertTrue(json.contains("\"mimeType\": \"image/png\""));
        assertTrue(json.contains("\"size\": 204800"));
        assertTrue(json.contains("\"relPath\": \"files/1-考试安排.png\""));
        assertFalse(json.contains("\"files\": []"));
    }

    @Test
    public void generateBatchIdMatchesContractPattern() {
        for (int i = 0; i < 10; i++) {
            String id = ShareIntake.generateBatchId();
            assertTrue("Expected valid batchId: " + id, ShareIntake.isValidBatchId(id));
        }
        assertFalse(ShareIntake.isValidBatchId("../bad"));
        assertFalse(ShareIntake.isValidBatchId("ab"));
        assertFalse(ShareIntake.isValidBatchId(""));
    }

    @Test
    public void combineShareTextDeduplicatesSubject() {
        assertEquals("Subject\nhttps://example.com", ShareIntake.combineShareText("Subject", "https://example.com"));
        assertEquals("Subject https://example.com", ShareIntake.combineShareText("Subject", "Subject https://example.com"));
        assertEquals("Only subject", ShareIntake.combineShareText("Only subject", null));
        assertEquals("", ShareIntake.combineShareText(null, "  "));
    }

    @Test
    public void pruneStaleBatchesRemovesOnlyOldEntries() throws Exception {
        File inbox = Files.createTempDirectory("lh-share-inbox-test-").toFile();
        try {
            long now = System.currentTimeMillis();
            File staleDir = new File(inbox, "staleBatch1234");
            File freshDir = new File(inbox, "freshBatch5678");
            assertTrue(staleDir.mkdirs());
            assertTrue(freshDir.mkdirs());
            File staleManifest = new File(staleDir, "share.json");
            File freshManifest = new File(freshDir, "share.json");
            Files.write(staleManifest.toPath(), "{}".getBytes(StandardCharsets.UTF_8));
            Files.write(freshManifest.toPath(), "{}".getBytes(StandardCharsets.UTF_8));

            long oldTime = now - ShareIntake.STALE_BATCH_AGE_MS - 60_000L;
            assertTrue(staleDir.setLastModified(oldTime));
            assertTrue(freshDir.setLastModified(now - 60_000L));

            ShareIntake.pruneStaleBatches(inbox, now);

            assertFalse("Stale batch should be pruned", staleDir.exists());
            assertTrue("Fresh batch should remain", freshDir.isDirectory());
            assertTrue("Fresh manifest should remain", freshManifest.isFile());
        } finally {
            ShareIntake.deleteTree(inbox);
        }
    }
}
