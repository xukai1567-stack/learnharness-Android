package ai.learnharness.android;

import org.junit.Test;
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
}
