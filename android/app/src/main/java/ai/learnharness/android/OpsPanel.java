package ai.learnharness.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.graphics.Typeface;
import android.net.Uri;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Lightweight native Android operations panel: restart server, view logs, clear imports, check GitHub updates. */
final class OpsPanel {
    static final String PREFS = "lh_android_prefs";
    static final String PREF_SHOW_FAB = "show_ops_fab";
    private static final String LATEST_RELEASE_API = "https://api.github.com/repos/xukai1567-stack/learnharness-Android/releases/latest";

    interface Actions {
        void onRestartRuntime();
        void onToggleFloatingHandle(boolean visible);
    }

    private OpsPanel() {}

    static boolean isFloatingHandleVisible(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(PREF_SHOW_FAB, true);
    }

    static void show(Activity activity, Actions actions) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        String status = RuntimeService.ready
            ? "运行中 (" + RuntimeService.origin + ")"
            : (RuntimeService.failure != null ? "异常: " + RuntimeService.failure : "启动中…");
        File profile = new File(activity.getFilesDir(), "profile");
        long importsBytes = dirSize(new File(profile, "imports"));
        long workspaceBytes = dirSize(new File(profile, "workspace"));
        boolean fabVisible = isFloatingHandleVisible(activity);
        String version = currentVersion(activity);

        String[] items = new String[]{
            "重启本地服务（当前：" + status + "）",
            "查看 / 复制运行日志 (runtime.log)",
            "清理会话附件缓存 imports（" + formatBytes(importsBytes) + "）",
            "清理导入文件夹 workspace（" + formatBytes(workspaceBytes) + "）",
            "检查 GitHub 新版本（当前 v" + version + "）",
            fabVisible ? "隐藏屏幕悬浮圆点（仍可从通知栏打开）" : "显示屏幕悬浮圆点",
        };

        new AlertDialog.Builder(activity)
            .setTitle("LearnHarness 运维面板")
            .setItems(items, (dialog, which) -> {
                switch (which) {
                    case 0:
                        actions.onRestartRuntime();
                        break;
                    case 1:
                        showRuntimeLog(activity);
                        break;
                    case 2:
                        confirmClearDir(activity, new File(profile, "imports"), "会话附件缓存 (imports)");
                        break;
                    case 3:
                        confirmClearDir(activity, new File(profile, "workspace"), "导入文件夹 (workspace)");
                        break;
                    case 4:
                        checkForUpdates(activity, version);
                        break;
                    case 5:
                        boolean next = !fabVisible;
                        activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_SHOW_FAB, next).apply();
                        actions.onToggleFloatingHandle(next);
                        Toast.makeText(activity, next ? "已显示悬浮圆点" : "已隐藏悬浮圆点，可随时从下拉通知栏打开面板", Toast.LENGTH_LONG).show();
                        break;
                    default:
                        break;
                }
            })
            .setNegativeButton("关闭", null)
            .show();
    }

    private static void showRuntimeLog(Activity activity) {
        File logFile = new File(activity.getCacheDir(), "runtime.log");
        String content = readTail(logFile, 16 * 1024);
        if (content.isEmpty()) content = "(runtime.log 为空)";
        final String logText = content;
        TextView view = new TextView(activity);
        view.setText(logText);
        view.setTypeface(Typeface.MONOSPACE);
        view.setTextSize(11f);
        view.setPadding(32, 24, 32, 24);
        view.setTextIsSelectable(true);
        ScrollView scroll = new ScrollView(activity);
        scroll.addView(view);
        new AlertDialog.Builder(activity)
            .setTitle("运行日志 (最近 16 KB)")
            .setView(scroll)
            .setPositiveButton("复制日志", (d, w) -> {
                ClipboardManager cm = activity.getSystemService(ClipboardManager.class);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("LearnHarness runtime.log", logText));
                Toast.makeText(activity, "已复制运行日志", Toast.LENGTH_SHORT).show();
            })
            .setNegativeButton("关闭", null)
            .show();
    }

    private static void confirmClearDir(Activity activity, File dir, String label) {
        long size = dirSize(dir);
        if (size == 0) {
            Toast.makeText(activity, label + " 当前为空", Toast.LENGTH_SHORT).show();
            return;
        }
        new AlertDialog.Builder(activity)
            .setTitle("清理 " + label)
            .setMessage("将删除 " + formatBytes(size) + " 的已导入文件（不影响聊天记录和知识图谱）。确认清理？")
            .setPositiveButton("确认清理", (d, w) -> {
                new Thread(() -> {
                    FolderImporter.deleteTree(dir);
                    activity.runOnUiThread(() -> Toast.makeText(activity, "已清理 " + label, Toast.LENGTH_SHORT).show());
                }, "learnharness-clean").start();
            })
            .setNegativeButton("取消", null)
            .show();
    }

    private static void checkForUpdates(Activity activity, String currentVersion) {
        Toast.makeText(activity, "正在检查 GitHub 新版本…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(LATEST_RELEASE_API).openConnection();
                conn.setRequestProperty("Accept", "application/vnd.github+json");
                conn.setRequestProperty("User-Agent", "LearnHarness-Android/" + currentVersion);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(10000);
                if (conn.getResponseCode() != 200) throw new IOException("HTTP " + conn.getResponseCode());
                String body;
                try (InputStream in = conn.getInputStream()) {
                    body = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                }
                JSONObject json = new JSONObject(body);
                String tag = json.optString("tag_name", "");
                String htmlUrl = json.optString("html_url", "https://github.com/xukai1567-stack/learnharness-Android/releases");
                String normalizedTag = tag.startsWith("v") ? tag.substring(1) : tag;
                boolean hasUpdate = !normalizedTag.isEmpty() && !normalizedTag.equals(currentVersion);
                activity.runOnUiThread(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()) return;
                    AlertDialog.Builder builder = new AlertDialog.Builder(activity)
                        .setTitle(hasUpdate ? "发现新版本 " + tag : "已是最新版本")
                        .setMessage(hasUpdate
                            ? "当前版本：v" + currentVersion + "\n最新版本：" + tag + "\n\n可前往 GitHub Releases 下载 APK 覆盖安装。"
                            : "当前版本 v" + currentVersion + " 已是 GitHub 最新版本。")
                        .setNegativeButton("关闭", null);
                    if (hasUpdate) {
                        builder.setPositiveButton("前往下载", (d, w) -> {
                            try { activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(htmlUrl))); }
                            catch (Exception ignored) {}
                        });
                    }
                    builder.show();
                });
            } catch (Exception error) {
                activity.runOnUiThread(() -> Toast.makeText(activity, "检查更新失败，请检查网络连接", Toast.LENGTH_LONG).show());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "learnharness-update-check").start();
    }

    private static String currentVersion(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName != null ? info.versionName : "0.0.0";
        } catch (Exception ignored) {
            return "0.0.0";
        }
    }

    static long dirSize(File dir) {
        if (dir == null || !dir.exists()) return 0;
        if (dir.isFile()) return dir.length();
        long sum = 0;
        File[] children = dir.listFiles();
        if (children != null) for (File child : children) sum += dirSize(child);
        return sum;
    }

    static String formatBytes(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format(java.util.Locale.US, "%.1f KB", bytes / 1024.0);
        if (bytes < 1024L * 1024 * 1024) return String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0));
        return String.format(java.util.Locale.US, "%.2f GB", bytes / (1024.0 * 1024.0 * 1024.0));
    }

    private static String readTail(File file, int maxBytes) {
        if (file == null || !file.isFile()) return "";
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            long len = raf.length();
            if (len <= 0) return "";
            int toRead = (int) Math.min(len, maxBytes);
            raf.seek(len - toRead);
            byte[] buf = new byte[toRead];
            raf.readFully(buf);
            return new String(buf, StandardCharsets.UTF_8).trim();
        } catch (IOException ignored) {
            return "";
        }
    }
}
