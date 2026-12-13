package ai.learnharness.android;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/** Copies a user-selected SAF directory tree into app-private profile/workspace for the agent. */
final class FolderImporter {
    private static final int MAX_FILES = 2000;
    private static final int MAX_DEPTH = 16;
    private static final Set<String> SKIPPED_NAMES = new HashSet<>(Arrays.asList(
        ".git", "node_modules", ".next", "dist", "build", "__pycache__",
        ".venv", ".gradle", ".idea", ".DS_Store", "Thumbs.db"
    ));

    static final class Result {
        final String path;
        final int copiedFiles;
        final int skippedEntries;
        Result(String path, int copiedFiles, int skippedEntries) {
            this.path = path;
            this.copiedFiles = copiedFiles;
            this.skippedEntries = skippedEntries;
        }
    }

    private FolderImporter() {}

    static String sanitizeName(String raw, String fallback) {
        if (raw == null) return fallback;
        String cleaned = raw.replaceAll("[/\\\\\\p{Cntrl}:*?\"<>|]", "_").trim();
        while (cleaned.startsWith(".")) cleaned = cleaned.substring(1);
        if (cleaned.isEmpty()) return fallback;
        return cleaned.length() > 100 ? cleaned.substring(0, 100) : cleaned;
    }

    interface StagingCopier {
        void copyInto(File stagingDir) throws IOException;
    }

    static File importIntoUniqueDir(File workspaceRoot, String safeRoot, StagingCopier copier) throws IOException {
        if (!workspaceRoot.isDirectory() && !workspaceRoot.mkdirs()) {
            throw new IOException("Cannot create workspace directory");
        }
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
        File stagingDir = new File(workspaceRoot, ".importing-" + suffix);
        if (!stagingDir.mkdirs()) {
            throw new IOException("Cannot create staging folder");
        }
        try {
            copier.copyInto(stagingDir);
        } catch (IOException | RuntimeException e) {
            deleteTree(stagingDir);
            throw e;
        }
        File destRoot = new File(workspaceRoot, safeRoot + "-" + suffix);
        while (destRoot.exists()) {
            suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
            destRoot = new File(workspaceRoot, safeRoot + "-" + suffix);
        }
        if (!stagingDir.renameTo(destRoot)) {
            deleteTree(stagingDir);
            throw new IOException("Cannot finalize imported folder");
        }
        return destRoot;
    }

    static Result importTree(Context context, Uri treeUri) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
        Uri rootDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId);
        String displayName = queryDisplayName(resolver, rootDocUri);
        if (displayName == null || displayName.isEmpty()) {
            int colon = rootDocId.lastIndexOf(':');
            String tail = colon >= 0 ? rootDocId.substring(colon + 1) : rootDocId;
            int slash = tail.lastIndexOf('/');
            displayName = slash >= 0 ? tail.substring(slash + 1) : tail;
        }
        String safeRoot = sanitizeName(displayName, "folder");
        File workspaceRoot = new File(new File(context.getFilesDir(), "profile"), "workspace");

        int[] counts = new int[2]; // [copiedFiles, skippedEntries]
        byte[] buffer = new byte[64 * 1024];
        File destRoot = importIntoUniqueDir(workspaceRoot, safeRoot, stagingDir ->
            copyChildren(resolver, treeUri, rootDocId, stagingDir, 0, counts, buffer)
        );
        return new Result(destRoot.getAbsolutePath(), counts[0], counts[1]);
    }

    private static void copyChildren(
        ContentResolver resolver, Uri treeUri, String parentDocId,
        File targetDir, int depth, int[] counts, byte[] buffer
    ) throws IOException {
        if (depth > MAX_DEPTH) { counts[1]++; return; }
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        };
        try (Cursor cursor = resolver.query(childrenUri, projection, null, null, null)) {
            if (cursor == null) {
                if (depth == 0) throw new IOException("Cannot read selected folder");
                return;
            }
            while (cursor.moveToNext()) {
                String docId = cursor.getString(0);
                String rawName = cursor.getString(1);
                String mime = cursor.getString(2);
                if (rawName == null || SKIPPED_NAMES.contains(rawName)) {
                    counts[1]++;
                    continue;
                }
                String safe = sanitizeName(rawName, "item");
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    File sub = new File(targetDir, safe);
                    if (!sub.isDirectory() && !sub.mkdirs()) { counts[1]++; continue; }
                    copyChildren(resolver, treeUri, docId, sub, depth + 1, counts, buffer);
                } else {
                    if (counts[0] >= MAX_FILES) { counts[1]++; continue; }
                    Uri fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    File dest = new File(targetDir, safe);
                    try (InputStream in = resolver.openInputStream(fileUri); OutputStream out = new FileOutputStream(dest)) {
                        if (in == null) { counts[1]++; continue; }
                        int read;
                        while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
                        counts[0]++;
                    } catch (IOException | SecurityException ignored) {
                        dest.delete();
                        counts[1]++;
                    }
                }
            }
        }
    }

    private static String queryDisplayName(ContentResolver resolver, Uri docUri) {
        try (Cursor c = resolver.query(docUri, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {}
        return null;
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }
}
