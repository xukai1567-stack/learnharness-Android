package ai.learnharness.android;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Stages Android system share intents (ACTION_SEND / ACTION_SEND_MULTIPLE)
 * into <filesDir>/profile/data/shared-inbox/<batchId>/ for the local web app.
 */
final class ShareIntake {
    static final String KIND_PDF = "pdf";
    static final String KIND_IMAGES = "images";
    static final String KIND_TEXT = "text";

    static final int MAX_PDF_FILES = 5;
    static final int MAX_IMAGE_FILES = 5;
    static final long MAX_PDF_BYTES = 200L * 1024 * 1024;
    static final long MAX_IMAGE_BYTES = 25L * 1024 * 1024;
    static final long STALE_BATCH_AGE_MS = 24L * 60 * 60 * 1000;

    private static final int MAX_FILENAME_LENGTH = 120;
    private static final int BATCH_ID_LENGTH = 20;
    private static final String BATCH_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    private static final Pattern VALID_BATCH_ID = Pattern.compile("^[a-zA-Z0-9_-]{4,80}$");
    private static final SecureRandom RANDOM = new SecureRandom();

    static final class SharedFileEntry {
        final String name;
        final String mimeType;
        final long size;
        final String relPath;

        SharedFileEntry(String name, String mimeType, long size, String relPath) {
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
            this.relPath = relPath;
        }
    }

    static final class ShareManifest {
        final String id;
        final String kind;
        final String createdAt;
        final String text;
        final List<SharedFileEntry> files;

        ShareManifest(String id, String kind, String createdAt, String text, List<SharedFileEntry> files) {
            this.id = id;
            this.kind = kind;
            this.createdAt = createdAt;
            this.text = text == null ? "" : text;
            this.files = files == null ? Collections.emptyList() : Collections.unmodifiableList(new ArrayList<>(files));
        }
    }

    static final class IntakeResult {
        final String batchId;
        final String kind;
        final int fileCount;

        IntakeResult(String batchId, String kind, int fileCount) {
            this.batchId = batchId;
            this.kind = kind;
            this.fileCount = fileCount;
        }
    }

    private static final class ResolvedUri {
        final Uri uri;
        final String rawName;
        final String mimeType;
        final long declaredSize;

        ResolvedUri(Uri uri, String rawName, String mimeType, long declaredSize) {
            this.uri = uri;
            this.rawName = rawName;
            this.mimeType = mimeType;
            this.declaredSize = declaredSize;
        }
    }

    private ShareIntake() {}

    static boolean isShareIntent(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    static File sharedInboxRoot(Context context) {
        return new File(new File(new File(context.getFilesDir(), "profile"), "data"), "shared-inbox");
    }

    static String generateBatchId() {
        StringBuilder sb = new StringBuilder(BATCH_ID_LENGTH);
        for (int i = 0; i < BATCH_ID_LENGTH; i++) {
            sb.append(BATCH_ID_ALPHABET.charAt(RANDOM.nextInt(BATCH_ID_ALPHABET.length())));
        }
        return sb.toString();
    }

    static boolean isValidBatchId(String batchId) {
        return batchId != null && VALID_BATCH_ID.matcher(batchId).matches();
    }

    static boolean isPdf(String mimeType, String fileName) {
        if (mimeType != null && "application/pdf".equalsIgnoreCase(mimeType.trim())) {
            return true;
        }
        if (fileName != null) {
            return fileName.trim().toLowerCase(Locale.ROOT).endsWith(".pdf");
        }
        return false;
    }

    static boolean isImage(String mimeType, String fileName) {
        if (mimeType != null && mimeType.trim().toLowerCase(Locale.ROOT).startsWith("image/")) {
            return true;
        }
        if (fileName != null) {
            String lower = fileName.trim().toLowerCase(Locale.ROOT);
            return lower.endsWith(".png")
                || lower.endsWith(".jpg")
                || lower.endsWith(".jpeg")
                || lower.endsWith(".webp");
        }
        return false;
    }

    /**
     * Classifies a share payload into "pdf", "images", "text", or null if unsupported.
     */
    static String classifyShareKind(List<String> mimeTypes, List<String> fileNames, String text) {
        int count = Math.max(
            mimeTypes == null ? 0 : mimeTypes.size(),
            fileNames == null ? 0 : fileNames.size()
        );
        boolean hasPdf = false;
        boolean hasImage = false;
        for (int i = 0; i < count; i++) {
            String mime = (mimeTypes != null && i < mimeTypes.size()) ? mimeTypes.get(i) : null;
            String name = (fileNames != null && i < fileNames.size()) ? fileNames.get(i) : null;
            if (isPdf(mime, name)) {
                hasPdf = true;
            } else if (isImage(mime, name)) {
                hasImage = true;
            }
        }
        if (hasPdf) return KIND_PDF;
        if (hasImage) return KIND_IMAGES;
        if (text != null && !text.trim().isEmpty()) return KIND_TEXT;
        return null;
    }

    /**
     * Sanitizes a shared filename to strip path separators, traversal sequences, and control chars.
     */
    static String sanitizeFileName(String rawName, String fallbackName) {
        String safeFallback = (fallbackName == null || fallbackName.trim().isEmpty()) ? "shared-file" : fallbackName.trim();
        if (rawName == null) return safeFallback;

        // Strip any directory segments first if a path was supplied.
        String base = rawName.replace('\\', '/');
        int lastSlash = base.lastIndexOf('/');
        if (lastSlash >= 0) {
            base = base.substring(lastSlash + 1);
        }

        // Replace unsafe filename characters and control characters.
        String cleaned = base.replaceAll("[/\\\\\\p{Cntrl}:*?\"<>|]", "_").trim();

        // Collapse any ".." traversal sequences.
        while (cleaned.contains("..")) {
            cleaned = cleaned.replace("..", ".");
        }
        // Strip leading dots/spaces and trailing dots/spaces.
        while (cleaned.startsWith(".") || cleaned.startsWith(" ")) {
            cleaned = cleaned.substring(1);
        }
        while (cleaned.endsWith(".") || cleaned.endsWith(" ")) {
            cleaned = cleaned.substring(0, cleaned.length() - 1);
        }

        if (cleaned.isEmpty()) return safeFallback;

        if (cleaned.length() > MAX_FILENAME_LENGTH) {
            int dot = cleaned.lastIndexOf('.');
            if (dot > 0 && dot < cleaned.length() - 1 && (cleaned.length() - dot) <= 12) {
                String ext = cleaned.substring(dot);
                int maxBase = Math.max(1, MAX_FILENAME_LENGTH - ext.length());
                cleaned = cleaned.substring(0, maxBase) + ext;
            } else {
                cleaned = cleaned.substring(0, MAX_FILENAME_LENGTH);
            }
        }
        return cleaned;
    }

    static String combineShareText(String subject, String text) {
        String s = subject == null ? "" : subject.trim();
        String t = text == null ? "" : text.trim();
        if (s.isEmpty()) return t;
        if (t.isEmpty()) return s;
        if (t.contains(s)) return t;
        return s + "\n" + t;
    }

    /**
     * Serializes a ShareManifest to JSON using pure Java string escaping (no org.json dependency).
     */
    static String serializeManifestJson(ShareManifest manifest) {
        StringBuilder sb = new StringBuilder(256);
        sb.append("{\n");
        sb.append("  \"id\": ");
        appendJsonString(sb, manifest.id == null ? "" : manifest.id);
        sb.append(",\n");
        sb.append("  \"kind\": ");
        appendJsonString(sb, manifest.kind == null ? "" : manifest.kind);
        sb.append(",\n");
        sb.append("  \"createdAt\": ");
        appendJsonString(sb, manifest.createdAt == null ? "" : manifest.createdAt);
        sb.append(",\n");
        sb.append("  \"text\": ");
        appendJsonString(sb, manifest.text == null ? "" : manifest.text);
        sb.append(",\n");
        sb.append("  \"files\": [");
        if (!manifest.files.isEmpty()) {
            sb.append('\n');
            for (int i = 0; i < manifest.files.size(); i++) {
                SharedFileEntry f = manifest.files.get(i);
                sb.append("    {\n");
                sb.append("      \"name\": ");
                appendJsonString(sb, f.name == null ? "" : f.name);
                sb.append(",\n");
                sb.append("      \"mimeType\": ");
                appendJsonString(sb, f.mimeType == null ? "" : f.mimeType);
                sb.append(",\n");
                sb.append("      \"size\": ").append(f.size).append(",\n");
                sb.append("      \"relPath\": ");
                appendJsonString(sb, f.relPath == null ? "" : f.relPath);
                sb.append('\n');
                sb.append("    }");
                if (i + 1 < manifest.files.size()) sb.append(',');
                sb.append('\n');
            }
            sb.append("  ");
        }
        sb.append("]\n");
        sb.append("}\n");
        return sb.toString();
    }

    private static void appendJsonString(StringBuilder sb, String value) {
        sb.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                    break;
            }
        }
        sb.append('"');
    }

    static void pruneStaleBatches(File inboxRoot, long nowMs) {
        if (inboxRoot == null || !inboxRoot.isDirectory()) return;
        File[] children = inboxRoot.listFiles();
        if (children == null) return;
        long cutoff = nowMs - STALE_BATCH_AGE_MS;
        for (File child : children) {
            if (child.lastModified() < cutoff) {
                deleteTree(child);
            }
        }
    }

    static IntakeResult ingest(Context context, Intent intent) throws IOException {
        if (!isShareIntent(intent)) {
            throw new IOException("Unsupported intent");
        }
        File inboxRoot = sharedInboxRoot(context);
        pruneStaleBatches(inboxRoot, System.currentTimeMillis());

        ContentResolver resolver = context.getContentResolver();
        List<Uri> uris = extractUris(intent);
        String combinedText = extractText(intent);

        List<ResolvedUri> resolved = new ArrayList<>(uris.size());
        List<String> mimes = new ArrayList<>(uris.size());
        List<String> names = new ArrayList<>(uris.size());
        String intentType = intent.getType();

        for (Uri uri : uris) {
            ResolvedUri info = resolveUriMetadata(resolver, uri, intentType);
            resolved.add(info);
            mimes.add(info.mimeType);
            names.add(info.rawName);
        }

        String kind = classifyShareKind(mimes, names, combinedText);
        if (kind == null) {
            throw new IOException("Unsupported shared content");
        }

        List<ResolvedUri> selected = new ArrayList<>();
        long maxBytesPerFile = 0L;
        if (KIND_PDF.equals(kind)) {
            maxBytesPerFile = MAX_PDF_BYTES;
            for (ResolvedUri item : resolved) {
                if (isPdf(item.mimeType, item.rawName)) {
                    selected.add(item);
                    if (selected.size() >= MAX_PDF_FILES) break;
                }
            }
        } else if (KIND_IMAGES.equals(kind)) {
            maxBytesPerFile = MAX_IMAGE_BYTES;
            for (ResolvedUri item : resolved) {
                if (isImage(item.mimeType, item.rawName)) {
                    selected.add(item);
                    if (selected.size() >= MAX_IMAGE_FILES) break;
                }
            }
        }

        if ((KIND_PDF.equals(kind) || KIND_IMAGES.equals(kind)) && selected.isEmpty()) {
            throw new IOException("No readable files in share");
        }

        if (!inboxRoot.isDirectory() && !inboxRoot.mkdirs()) {
            throw new IOException("Cannot create shared-inbox directory");
        }

        String batchId = generateBatchId();
        File batchDir = new File(inboxRoot, batchId);
        while (batchDir.exists()) {
            batchId = generateBatchId();
            batchDir = new File(inboxRoot, batchId);
        }
        if (!batchDir.mkdirs()) {
            throw new IOException("Cannot create share batch directory");
        }

        try {
            List<SharedFileEntry> entries = new ArrayList<>(selected.size());
            if (!selected.isEmpty()) {
                File filesDir = new File(batchDir, "files");
                if (!filesDir.mkdirs()) {
                    throw new IOException("Cannot create share files directory");
                }
                byte[] buffer = new byte[64 * 1024];
                for (int i = 0; i < selected.size(); i++) {
                    ResolvedUri item = selected.get(i);
                    if (item.declaredSize > maxBytesPerFile) {
                        throw new IOException("Shared file exceeds size limit");
                    }
                    String normalizedMime = normalizeMimeType(kind, item.mimeType, item.rawName);
                    String fallbackName = defaultFileName(kind, normalizedMime, i + 1);
                    String safeName = sanitizeFileName(item.rawName, fallbackName);
                    String storedName = i + "-" + safeName;
                    File dest = new File(filesDir, storedName);
                    long written = copyStreamWithLimit(resolver, item.uri, dest, maxBytesPerFile, buffer);
                    entries.add(new SharedFileEntry(safeName, normalizedMime, written, "files/" + storedName));
                }
            }

            ShareManifest manifest = new ShareManifest(
                batchId,
                kind,
                Instant.now().toString(),
                combinedText,
                entries
            );
            String json = serializeManifestJson(manifest);
            File manifestFile = new File(batchDir, "share.json");
            try (OutputStream out = new FileOutputStream(manifestFile)) {
                out.write(json.getBytes(StandardCharsets.UTF_8));
            }
            return new IntakeResult(batchId, kind, entries.size());
        } catch (IOException | RuntimeException error) {
            deleteTree(batchDir);
            throw error;
        }
    }

    private static List<Uri> extractUris(Intent intent) {
        List<Uri> result = new ArrayList<>();
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
            if (single != null) result.add(single);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> multi = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
            if (multi != null) {
                for (Uri uri : multi) {
                    if (uri != null) result.add(uri);
                }
            }
        }
        if (result.isEmpty()) {
            ClipData clip = intent.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) result.add(uri);
                }
            }
        }
        return result;
    }

    private static String extractText(Intent intent) {
        CharSequence rawText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        CharSequence rawSubject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        String text = rawText == null ? null : rawText.toString();
        String subject = rawSubject == null ? null : rawSubject.toString();
        if ((text == null || text.trim().isEmpty()) && intent.getClipData() != null && intent.getClipData().getItemCount() > 0) {
            CharSequence clipText = intent.getClipData().getItemAt(0).getText();
            if (clipText != null) text = clipText.toString();
        }
        return combineShareText(subject, text);
    }

    private static ResolvedUri resolveUriMetadata(ContentResolver resolver, Uri uri, String fallbackIntentType) {
        String displayName = null;
        long size = -1L;
        try (Cursor cursor = resolver.query(
            uri,
            new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE},
            null,
            null,
            null
        )) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    displayName = cursor.getString(nameIdx);
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    size = cursor.getLong(sizeIdx);
                }
            }
        } catch (Exception ignored) {
            // Some third-party FileProviders do not support OpenableColumns queries.
        }
        if (displayName == null || displayName.trim().isEmpty()) {
            displayName = uri.getLastPathSegment();
        }
        String mimeType = null;
        try {
            mimeType = resolver.getType(uri);
        } catch (Exception ignored) {
        }
        if (mimeType == null || mimeType.trim().isEmpty() || "*/*".equals(mimeType.trim())) {
            if (fallbackIntentType != null && !fallbackIntentType.trim().isEmpty() && !"*/*".equals(fallbackIntentType.trim())) {
                mimeType = fallbackIntentType.trim();
            }
        }
        return new ResolvedUri(uri, displayName, mimeType, size);
    }

    private static String normalizeMimeType(String kind, String mimeType, String rawName) {
        String lowerName = rawName == null ? "" : rawName.trim().toLowerCase(Locale.ROOT);
        if (KIND_PDF.equals(kind)) {
            return "application/pdf";
        }
        if (mimeType != null) {
            String trimmed = mimeType.trim().toLowerCase(Locale.ROOT);
            if (trimmed.startsWith("image/") && !trimmed.equals("image/*")) {
                return trimmed;
            }
        }
        if (lowerName.endsWith(".png")) return "image/png";
        if (lowerName.endsWith(".webp")) return "image/webp";
        return "image/jpeg";
    }

    private static String defaultFileName(String kind, String mimeType, int oneBasedIndex) {
        if (KIND_PDF.equals(kind)) {
            return "shared-" + oneBasedIndex + ".pdf";
        }
        if ("image/png".equals(mimeType)) return "shared-" + oneBasedIndex + ".png";
        if ("image/webp".equals(mimeType)) return "shared-" + oneBasedIndex + ".webp";
        return "shared-" + oneBasedIndex + ".jpg";
    }

    private static long copyStreamWithLimit(
        ContentResolver resolver,
        Uri uri,
        File dest,
        long maxBytes,
        byte[] buffer
    ) throws IOException {
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) {
                throw new IOException("Cannot open shared stream");
            }
            long total = 0L;
            try (OutputStream out = new FileOutputStream(dest)) {
                int read;
                while ((read = in.read(buffer)) != -1) {
                    total += read;
                    if (total > maxBytes) {
                        throw new IOException("Shared file exceeds size limit");
                    }
                    out.write(buffer, 0, read);
                }
            }
            return total;
        } catch (SecurityException error) {
            throw new IOException("Permission denied reading shared file", error);
        }
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteTree(child);
        }
        file.delete();
    }
}
