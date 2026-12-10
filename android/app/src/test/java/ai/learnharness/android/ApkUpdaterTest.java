package ai.learnharness.android;

import org.junit.Test;
import static org.junit.Assert.*;

public class ApkUpdaterTest {
    @Test
    public void buildDownloadUrl_appliesValidMirrorPrefix() {
        String raw = "https://github.com/xukai1567-stack/learnharness-Android/releases/download/v0.8.0-android.15/app.apk";
        assertEquals(raw, OpsPanel.buildDownloadUrl(raw, ""));
        assertEquals(raw, OpsPanel.buildDownloadUrl(raw, "ftp://invalid/"));
        assertEquals("https://ghproxy.net/" + raw, OpsPanel.buildDownloadUrl(raw, "https://ghproxy.net"));
        assertEquals("https://ghproxy.net/" + raw, OpsPanel.buildDownloadUrl(raw, "https://ghproxy.net/"));
    }

    @Test
    public void apkFileProvider_rejectsTraversalAndNonApk() {
        assertTrue(ApkFileProvider.isSafeApkFilename("LearnHarness-v0.8.0-android.15.apk"));
        assertFalse(ApkFileProvider.isSafeApkFilename("../evil.apk"));
        assertFalse(ApkFileProvider.isSafeApkFilename("a/b.apk"));
        assertFalse(ApkFileProvider.isSafeApkFilename("notes.txt"));
        assertFalse(ApkFileProvider.isSafeApkFilename(null));
    }
}
