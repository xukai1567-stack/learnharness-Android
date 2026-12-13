package ai.learnharness.android;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import static org.junit.Assert.*;

public class OpsAndFolderTest {
    @Test public void sanitizeFolderNameStripsTraversalAndPreservesUnicode() {
        assertEquals("高等数学讲义", FolderImporter.sanitizeName("..高等数学讲义", "folder"));
        assertEquals("a_b_c", FolderImporter.sanitizeName("a/b:c", "folder"));
        assertEquals("folder", FolderImporter.sanitizeName("...", "folder"));
        assertEquals("folder", FolderImporter.sanitizeName(null, "folder"));
    }

    @Test public void formatBytesFormatsHumanReadableUnits() {
        assertEquals("512 B", OpsPanel.formatBytes(512));
        assertEquals("2.0 KB", OpsPanel.formatBytes(2048));
        assertEquals("1.5 MB", OpsPanel.formatBytes(1572864));
    }

    @Test public void folderImportPreservesExistingOnDuplicateAndFailure() throws Exception {
        File workspace = Files.createTempDirectory("lh-folder-test-").toFile();
        try {
            File first = FolderImporter.importIntoUniqueDir(workspace, "Notes", dir -> {
                Files.write(new File(dir, "a.txt").toPath(), "first".getBytes(StandardCharsets.UTF_8));
            });
            assertTrue(first.isDirectory());
            assertEquals("first", new String(Files.readAllBytes(new File(first, "a.txt").toPath()), StandardCharsets.UTF_8));

            // Second import with same folder name succeeds into a distinct directory
            File second = FolderImporter.importIntoUniqueDir(workspace, "Notes", dir -> {
                Files.write(new File(dir, "b.txt").toPath(), "second".getBytes(StandardCharsets.UTF_8));
            });
            assertNotEquals(first.getAbsolutePath(), second.getAbsolutePath());
            assertTrue(new File(first, "a.txt").isFile());
            assertTrue(new File(second, "b.txt").isFile());

            // Third import fails mid-way -> throws, preserves first & second, leaves no .importing-* dir
            try {
                FolderImporter.importIntoUniqueDir(workspace, "Notes", dir -> {
                    Files.write(new File(dir, "partial.txt").toPath(), "bad".getBytes(StandardCharsets.UTF_8));
                    throw new IOException("SAF read failed");
                });
                fail("Expected IOException");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("SAF read failed"));
            }
            assertTrue(new File(first, "a.txt").isFile());
            assertTrue(new File(second, "b.txt").isFile());
            File[] leftovers = workspace.listFiles((d, name) -> name.startsWith(".importing-"));
            assertNotNull(leftovers);
            assertEquals(0, leftovers.length);
        } finally {
            FolderImporter.deleteTree(workspace);
        }
    }

    @Test public void runtimeServiceIdleCheckStaysAliveOnEndpointError() {
        RuntimeService.JsonEndpoint failingActivity = path -> {
            throw new IOException("connection refused");
        };
        assertFalse(RuntimeService.isRuntimeIdle(failingActivity));
        assertEquals(RuntimeService.ParseBatchOutcome.NONE, RuntimeService.classifyFinishedJobs(null, null));
    }
}
