package ai.learnharness.android;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.regex.Pattern;

/**
 * Minimal read-only ContentProvider serving downloaded APK updates strictly
 * from `<cacheDir>/apk-updates/` without needing AndroidX FileProvider.
 */
public final class ApkFileProvider extends ContentProvider {
    public static final String AUTHORITY = "ai.learnharness.android.apkprovider";
    private static final Pattern SAFE_APK_NAME = Pattern.compile("^[A-Za-z0-9._-]+\\.apk$");

    static boolean isSafeApkFilename(String name) {
        return name != null && SAFE_APK_NAME.matcher(name).matches() && !name.contains("..");
    }

    public static Uri uriFor(File file) {
        return new Uri.Builder()
            .scheme("content")
            .authority(AUTHORITY)
            .appendPath(file.getName())
            .build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    private File resolveApkFile(Uri uri) throws FileNotFoundException {
        Context ctx = getContext();
        if (ctx == null || uri == null) throw new FileNotFoundException("Missing context or URI");
        String name = uri.getLastPathSegment();
        if (!isSafeApkFilename(name)) {
            throw new FileNotFoundException("Invalid APK filename");
        }
        File dir = new File(ctx.getCacheDir(), "apk-updates");
        File target = new File(dir, name);
        try {
            String dirCanon = dir.getCanonicalPath();
            String targetCanon = target.getCanonicalPath();
            if (!targetCanon.startsWith(dirCanon + File.separator)) {
                throw new FileNotFoundException("Path escapes apk-updates");
            }
        } catch (IOException e) {
            throw new FileNotFoundException("Canonical path check failed");
        }
        if (!target.isFile()) {
            throw new FileNotFoundException("APK not found");
        }
        return target;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) {
            throw new SecurityException("Read-only provider");
        }
        return ParcelFileDescriptor.open(resolveApkFile(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return "application/vnd.android.package-archive";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        try {
            File file = resolveApkFile(uri);
            String[] cols = projection != null ? projection : new String[] {
                OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE
            };
            MatrixCursor cursor = new MatrixCursor(cols, 1);
            Object[] row = new Object[cols.length];
            for (int i = 0; i < cols.length; i++) {
                if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = file.getName();
                else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = file.length();
            }
            cursor.addRow(row);
            return cursor;
        } catch (FileNotFoundException e) {
            return new MatrixCursor(new String[0], 0);
        }
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }
}
