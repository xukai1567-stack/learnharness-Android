package ai.learnharness.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/** Frosted-glass translucent native operations card for LearnHarness Android. */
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

    private static int dp(Context ctx, int value) {
        return Math.round(value * ctx.getResources().getDisplayMetrics().density);
    }

    private static GradientDrawable glassDrawable(Context ctx, int fillColor, int strokeColor, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(dp(ctx, radiusDp));
        d.setColor(fillColor);
        d.setStroke(Math.max(1, dp(ctx, 1)), strokeColor);
        return d;
    }

    private static LinearLayout actionTile(Context ctx, String icon, String title, String subtitle, Runnable onClick) {
        LinearLayout tile = new LinearLayout(ctx);
        tile.setOrientation(LinearLayout.VERTICAL);
        tile.setPadding(dp(ctx, 14), dp(ctx, 13), dp(ctx, 14), dp(ctx, 13));
        tile.setBackground(glassDrawable(ctx, Color.argb(34, 255, 255, 255), Color.argb(42, 255, 255, 255), 16));
        tile.setClickable(true);
        tile.setFocusable(true);
        tile.setOnClickListener(v -> onClick.run());

        TextView iconView = new TextView(ctx);
        iconView.setText(icon);
        iconView.setTextSize(18f);
        iconView.setTextColor(Color.rgb(236, 240, 250));
        tile.addView(iconView);

        TextView titleView = new TextView(ctx);
        titleView.setText(title);
        titleView.setTextSize(14f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setTextColor(Color.rgb(245, 247, 252));
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(-1, -2);
        tlp.topMargin = dp(ctx, 6);
        tile.addView(titleView, tlp);

        TextView subView = new TextView(ctx);
        subView.setText(subtitle);
        subView.setTextSize(11.5f);
        subView.setTextColor(Color.argb(175, 220, 226, 240));
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(-1, -2);
        slp.topMargin = dp(ctx, 2);
        tile.addView(subView, slp);
        return tile;
    }

    static void show(Activity activity, Actions actions) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        File profile = new File(activity.getFilesDir(), "profile");
        long importsBytes = dirSize(new File(profile, "imports"));
        long workspaceBytes = dirSize(new File(profile, "workspace"));
        boolean fabVisible = isFloatingHandleVisible(activity);
        String version = currentVersion(activity);

        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(activity, 20), dp(activity, 20), dp(activity, 20), dp(activity, 18));
        card.setBackground(glassDrawable(activity, Color.argb(206, 24, 26, 34), Color.argb(56, 255, 255, 255), 24));

        // Header row: Title + Status pill
        LinearLayout header = new LinearLayout(activity);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout titleBox = new LinearLayout(activity);
        titleBox.setOrientation(LinearLayout.VERTICAL);
        TextView title = new TextView(activity);
        title.setText("LearnHarness 运维");
        title.setTextSize(18f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.WHITE);
        titleBox.addView(title);

        TextView ver = new TextView(activity);
        ver.setText("v" + version + " · 127.0.0.1:43871");
        ver.setTextSize(11.5f);
        ver.setTextColor(Color.argb(165, 210, 218, 235));
        titleBox.addView(ver);
        header.addView(titleBox, new LinearLayout.LayoutParams(0, -2, 1f));

        TextView badge = new TextView(activity);
        boolean ok = RuntimeService.ready;
        badge.setText(ok ? "● 运行中" : (RuntimeService.failure != null ? "● 异常" : "● 启动中"));
        badge.setTextSize(11.5f);
        badge.setTextColor(ok ? Color.rgb(110, 231, 183) : Color.rgb(252, 165, 165));
        badge.setPadding(dp(activity, 10), dp(activity, 4), dp(activity, 10), dp(activity, 4));
        badge.setBackground(glassDrawable(
            activity,
            ok ? Color.argb(45, 16, 185, 129) : Color.argb(45, 239, 68, 68),
            ok ? Color.argb(90, 52, 211, 153) : Color.argb(90, 248, 113, 113),
            99
        ));
        header.addView(badge);
        card.addView(header);

        // 2x2 Frosted action grid
        LinearLayout row1 = new LinearLayout(activity);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams r1lp = new LinearLayout.LayoutParams(-1, -2);
        r1lp.topMargin = dp(activity, 16);

        LinearLayout restartTile = actionTile(activity, "↻", "重启本地服务", "恢复卡顿或断连", () -> {
            dialog.dismiss();
            actions.onRestartRuntime();
        });
        LinearLayout.LayoutParams leftTileLp = new LinearLayout.LayoutParams(0, -1, 1f);
        leftTileLp.rightMargin = dp(activity, 5);
        row1.addView(restartTile, leftTileLp);

        LinearLayout logTile = actionTile(activity, "≡", "运行日志", "查看 / 复制日志", () -> {
            dialog.dismiss();
            showRuntimeLog(activity);
        });
        LinearLayout.LayoutParams rightTileLp = new LinearLayout.LayoutParams(0, -1, 1f);
        rightTileLp.leftMargin = dp(activity, 5);
        row1.addView(logTile, rightTileLp);
        card.addView(row1, r1lp);

        LinearLayout row2 = new LinearLayout(activity);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams r2lp = new LinearLayout.LayoutParams(-1, -2);
        r2lp.topMargin = dp(activity, 10);

        LinearLayout importsTile = actionTile(activity, "⌫", "清理附件缓存", "imports · " + formatBytes(importsBytes), () -> {
            dialog.dismiss();
            confirmClearDir(activity, new File(profile, "imports"), "会话附件缓存 (imports)");
        });
        row2.addView(importsTile, leftTileLp);

        LinearLayout workspaceTile = actionTile(activity, "▤", "清理导入目录", "workspace · " + formatBytes(workspaceBytes), () -> {
            dialog.dismiss();
            confirmClearDir(activity, new File(profile, "workspace"), "导入文件夹 (workspace)");
        });
        row2.addView(workspaceTile, rightTileLp);
        card.addView(row2, r2lp);

        // Full-width Update check row
        LinearLayout updateRow = actionTile(activity, "↑", "检查 GitHub 新版本", "xukai1567-stack/learnharness-Android", () -> {
            dialog.dismiss();
            checkForUpdates(activity, version);
        });
        updateRow.setOrientation(LinearLayout.HORIZONTAL);
        updateRow.setGravity(Gravity.CENTER_VERTICAL);
        updateRow.removeAllViews();
        TextView upIcon = new TextView(activity);
        upIcon.setText("↑");
        upIcon.setTextSize(16f);
        upIcon.setTextColor(Color.rgb(147, 197, 253));
        upIcon.setPadding(0, 0, dp(activity, 10), 0);
        updateRow.addView(upIcon);
        LinearLayout upText = new LinearLayout(activity);
        upText.setOrientation(LinearLayout.VERTICAL);
        TextView upTitle = new TextView(activity);
        upTitle.setText("检查 GitHub 新版本");
        upTitle.setTextSize(13.5f);
        upTitle.setTypeface(Typeface.DEFAULT_BOLD);
        upTitle.setTextColor(Color.rgb(245, 247, 252));
        upText.addView(upTitle);
        TextView upSub = new TextView(activity);
        upSub.setText("当前 v" + version + " · 正式签名版可直接覆盖升级");
        upSub.setTextSize(11f);
        upSub.setTextColor(Color.argb(170, 210, 218, 235));
        upText.addView(upSub);
        updateRow.addView(upText, new LinearLayout.LayoutParams(0, -2, 1f));
        LinearLayout.LayoutParams ulp = new LinearLayout.LayoutParams(-1, -2);
        ulp.topMargin = dp(activity, 10);
        card.addView(updateRow, ulp);

        // Battery optimization / background keep-alive row
        PowerManager pm = activity.getSystemService(PowerManager.class);
        boolean ignoringBattery = pm != null && pm.isIgnoringBatteryOptimizations(activity.getPackageName());
        LinearLayout batteryRow = new LinearLayout(activity);
        batteryRow.setOrientation(LinearLayout.HORIZONTAL);
        batteryRow.setGravity(Gravity.CENTER_VERTICAL);
        batteryRow.setPadding(dp(activity, 14), dp(activity, 11), dp(activity, 14), dp(activity, 11));
        batteryRow.setBackground(glassDrawable(activity, Color.argb(30, 255, 255, 255), Color.argb(38, 255, 255, 255), 16));
        batteryRow.setClickable(true);
        batteryRow.setFocusable(true);
        batteryRow.setOnClickListener(v -> {
            dialog.dismiss();
            openBatterySettings(activity);
        });
        TextView batIcon = new TextView(activity);
        batIcon.setText(ignoringBattery ? "✓" : "⚡");
        batIcon.setTextSize(15f);
        batIcon.setTextColor(ignoringBattery ? Color.rgb(110, 231, 183) : Color.rgb(253, 224, 71));
        batIcon.setPadding(0, 0, dp(activity, 10), 0);
        batteryRow.addView(batIcon);
        LinearLayout batText = new LinearLayout(activity);
        batText.setOrientation(LinearLayout.VERTICAL);
        TextView batTitle = new TextView(activity);
        batTitle.setText(ignoringBattery ? "后台保活已开启（无限制）" : "后台保活 / 电池优化设置");
        batTitle.setTextSize(13.5f);
        batTitle.setTypeface(Typeface.DEFAULT_BOLD);
        batTitle.setTextColor(Color.rgb(245, 247, 252));
        batText.addView(batTitle);
        TextView batSub = new TextView(activity);
        batSub.setText(ignoringBattery ? "锁屏与切后台时 MinerU 解析不易被系统回收" : "防止 HyperOS / ColorOS 切后台中断解析与对话流");
        batSub.setTextSize(11f);
        batSub.setTextColor(Color.argb(170, 210, 218, 235));
        batText.addView(batSub);
        batteryRow.addView(batText, new LinearLayout.LayoutParams(0, -2, 1f));
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(-1, -2);
        blp.topMargin = dp(activity, 10);
        card.addView(batteryRow, blp);

        // Floating ball switch row
        LinearLayout fabRow = new LinearLayout(activity);
        fabRow.setOrientation(LinearLayout.HORIZONTAL);
        fabRow.setGravity(Gravity.CENTER_VERTICAL);
        fabRow.setPadding(dp(activity, 14), dp(activity, 10), dp(activity, 12), dp(activity, 10));
        fabRow.setBackground(glassDrawable(activity, Color.argb(30, 255, 255, 255), Color.argb(35, 255, 255, 255), 16));
        LinearLayout fabText = new LinearLayout(activity);
        fabText.setOrientation(LinearLayout.VERTICAL);
        TextView fabTitle = new TextView(activity);
        fabTitle.setText("显示悬浮球");
        fabTitle.setTextSize(13.5f);
        fabTitle.setTypeface(Typeface.DEFAULT_BOLD);
        fabTitle.setTextColor(Color.rgb(245, 247, 252));
        fabText.addView(fabTitle);
        TextView fabHint = new TextView(activity);
        fabHint.setText("关闭后可从「设置 → 通用」、通知栏或长按桌面图标打开");
        fabHint.setTextSize(10.5f);
        fabHint.setTextColor(Color.argb(165, 210, 218, 235));
        fabText.addView(fabHint);
        fabRow.addView(fabText, new LinearLayout.LayoutParams(0, -2, 1f));

        Switch fabSwitch = new Switch(activity);
        fabSwitch.setChecked(fabVisible);
        fabSwitch.setOnCheckedChangeListener((buttonView, isChecked) -> {
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_SHOW_FAB, isChecked).apply();
            actions.onToggleFloatingHandle(isChecked);
            Toast.makeText(activity, isChecked ? "已显示悬浮球" : "已隐藏，可在「设置 → 通用」或长按桌面图标重新打开", Toast.LENGTH_LONG).show();
        });
        fabRow.addView(fabSwitch);
        LinearLayout.LayoutParams flp = new LinearLayout.LayoutParams(-1, -2);
        flp.topMargin = dp(activity, 10);
        card.addView(fabRow, flp);

        // Close button
        TextView closeBtn = new TextView(activity);
        closeBtn.setText("关闭");
        closeBtn.setTextSize(13.5f);
        closeBtn.setTextColor(Color.argb(215, 230, 236, 248));
        closeBtn.setGravity(Gravity.CENTER);
        closeBtn.setPadding(0, dp(activity, 11), 0, dp(activity, 11));
        closeBtn.setBackground(glassDrawable(activity, Color.argb(26, 255, 255, 255), Color.argb(38, 255, 255, 255), 14));
        closeBtn.setOnClickListener(v -> dialog.dismiss());
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(-1, -2);
        clp.topMargin = dp(activity, 12);
        card.addView(closeBtn, clp);

        dialog.setContentView(card);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            WindowManager.LayoutParams wlp = window.getAttributes();
            int screenW = activity.getResources().getDisplayMetrics().widthPixels;
            wlp.width = Math.min(dp(activity, 400), screenW - dp(activity, 32));
            wlp.height = ViewGroup.LayoutParams.WRAP_CONTENT;
            wlp.dimAmount = 0.42f;
            if (Build.VERSION.SDK_INT >= 31) {
                window.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND);
                wlp.setBlurBehindRadius(42);
            }
            window.setAttributes(wlp);
        }
        dialog.show();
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

    private static final String RELEASES_PAGE = "https://github.com/xukai1567-stack/learnharness-Android/releases";
    private static final String LATEST_RELEASE_REDIRECT = RELEASES_PAGE + "/latest";
    private static final String PREFS_NAME = "lh_ops_prefs";
    private static final String KEY_MIRROR_PREFIX = "github_mirror_prefix";

    static String buildDownloadUrl(String apkUrl, String mirrorPrefix) {
        if (mirrorPrefix == null) return apkUrl;
        String trimmed = mirrorPrefix.trim();
        if (trimmed.isEmpty()) return apkUrl;
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return apkUrl;
        return (trimmed.endsWith("/") ? trimmed : trimmed + "/") + apkUrl;
    }

    private static String[] fetchLatestRelease(String currentVersion) throws IOException, org.json.JSONException {
        IOException firstError = null;
        // 1. Primary: GitHub Releases JSON API
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(LATEST_RELEASE_API).openConnection();
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "LearnHarness-Android/" + currentVersion);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            int code = conn.getResponseCode();
            if (code == 200) {
                try (InputStream in = conn.getInputStream()) {
                    JSONObject json = new JSONObject(new String(in.readAllBytes(), StandardCharsets.UTF_8));
                    String tag = json.optString("tag_name", "");
                    String htmlUrl = json.optString("html_url", RELEASES_PAGE);
                    String apkUrl = "";
                    org.json.JSONArray assets = json.optJSONArray("assets");
                    if (assets != null) {
                        for (int i = 0; i < assets.length(); i++) {
                            JSONObject a = assets.optJSONObject(i);
                            if (a == null) continue;
                            String name = a.optString("name", "");
                            if (name.endsWith(".apk")) {
                                apkUrl = a.optString("browser_download_url", "");
                                break;
                            }
                        }
                    }
                    if (apkUrl.isEmpty() && !tag.isEmpty()) {
                        apkUrl = RELEASES_PAGE + "/download/" + tag + "/LearnHarness-" + tag + "-arm64-release.apk";
                    }
                    if (!tag.isEmpty()) return new String[] { tag, htmlUrl, apkUrl };
                }
            }
            firstError = new IOException("API HTTP " + code);
        } catch (IOException e) {
            firstError = e;
        } finally {
            if (conn != null) conn.disconnect();
        }

        // 2. Fallback: github.com /releases/latest 302 Location (no API rate limit!)
        HttpURLConnection redir = null;
        try {
            redir = (HttpURLConnection) new URL(LATEST_RELEASE_REDIRECT).openConnection();
            redir.setInstanceFollowRedirects(false);
            redir.setRequestProperty("User-Agent", "LearnHarness-Android/" + currentVersion);
            redir.setConnectTimeout(10000);
            redir.setReadTimeout(10000);
            int code = redir.getResponseCode();
            String loc = redir.getHeaderField("Location");
            if ((code == 301 || code == 302 || code == 307 || code == 308) && loc != null && loc.contains("/tag/")) {
                String tag = loc.substring(loc.lastIndexOf("/tag/") + 5).trim();
                String apkUrl = RELEASES_PAGE + "/download/" + tag + "/LearnHarness-" + tag + "-arm64-release.apk";
                if (!tag.isEmpty()) return new String[] { tag, loc, apkUrl };
            }
            throw firstError != null ? firstError : new IOException("HTTP " + code);
        } finally {
            if (redir != null) redir.disconnect();
        }
    }

    private static void checkForUpdates(Activity activity, String currentVersion) {
        Toast.makeText(activity, "正在检查 GitHub 新版本…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                String[] latest = fetchLatestRelease(currentVersion);
                String tag = latest[0];
                String htmlUrl = latest[1];
                String apkUrl = latest[2];
                String normalizedTag = tag.startsWith("v") ? tag.substring(1) : tag;
                boolean hasUpdate = !normalizedTag.isEmpty() && !normalizedTag.equals(currentVersion);
                activity.runOnUiThread(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()) return;
                    AlertDialog.Builder builder = new AlertDialog.Builder(activity)
                        .setTitle(hasUpdate ? "发现新版本 " + tag : "已是最新版本")
                        .setMessage(hasUpdate
                            ? "当前版本：v" + currentVersion + "\n最新版本：" + tag + "\n\n可直接应用内下载安装；国内网络可填写 GitHub 加速镜像前缀（可选）："
                            : "当前版本 v" + currentVersion + " 已是 GitHub 最新版本。")
                        .setNegativeButton("关闭", null);
                    if (hasUpdate) {
                        SharedPreferences prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                        EditText mirrorInput = new EditText(activity);
                        mirrorInput.setHint("可选加速前缀，如 https://ghproxy.net/");
                        mirrorInput.setText(prefs.getString(KEY_MIRROR_PREFIX, ""));
                        mirrorInput.setSingleLine(true);
                        int pad = dp(activity, 16);
                        LinearLayout box = new LinearLayout(activity);
                        box.setOrientation(LinearLayout.VERTICAL);
                        box.setPadding(pad, dp(activity, 4), pad, 0);
                        box.addView(mirrorInput);
                        builder.setView(box);

                        builder.setPositiveButton("应用内下载安装", (d, w) -> {
                            String mirror = mirrorInput.getText().toString().trim();
                            prefs.edit().putString(KEY_MIRROR_PREFIX, mirror).apply();
                            downloadAndInstallApk(activity, tag, apkUrl, mirror, htmlUrl);
                        });
                        builder.setNeutralButton("浏览器打开", (d, w) -> {
                            try { activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(htmlUrl))); }
                            catch (Exception ignored) {}
                        });
                    }
                    builder.show();
                });
            } catch (Exception error) {
                String detail = error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName();
                activity.runOnUiThread(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()) return;
                    new AlertDialog.Builder(activity)
                        .setTitle("无法连接 GitHub 检查更新")
                        .setMessage("原因：" + detail + "\n\n如处于国内直连网络，请开启代理后重试，或直接用浏览器打开 Releases 页面。")
                        .setPositiveButton("浏览器打开 Releases", (d, w) -> {
                            try { activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(RELEASES_PAGE))); }
                            catch (Exception ignored) {}
                        })
                        .setNegativeButton("关闭", null)
                        .show();
                });
            }
        }, "learnharness-update-check").start();
    }

    private static void downloadAndInstallApk(
        Activity activity,
        String tag,
        String apkUrl,
        String mirrorPrefix,
        String htmlUrl
    ) {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        int pad = dp(activity, 20);
        LinearLayout layout = new LinearLayout(activity);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setPadding(pad, dp(activity, 12), pad, dp(activity, 8));

        TextView statusText = new TextView(activity);
        statusText.setText("正在连接下载服务器…");
        statusText.setTextSize(13f);
        layout.addView(statusText);

        ProgressBar progressBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setIndeterminate(true);
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        pbLp.topMargin = dp(activity, 12);
        layout.addView(progressBar, pbLp);

        AlertDialog progressDialog = new AlertDialog.Builder(activity)
            .setTitle("正在下载 " + tag)
            .setView(layout)
            .setCancelable(false)
            .setNegativeButton("取消", (d, w) -> cancelled.set(true))
            .create();
        progressDialog.show();

        new Thread(() -> {
            String safeTag = tag.replaceAll("[^A-Za-z0-9._-]", "_");
            File cacheDir = new File(activity.getCacheDir(), "apk-updates");
            if (!cacheDir.exists()) cacheDir.mkdirs();
            File partFile = new File(cacheDir, "LearnHarness-" + safeTag + ".apk.part");
            File apkFile = new File(cacheDir, "LearnHarness-" + safeTag + ".apk");

            HttpURLConnection conn = null;
            try {
                String currentUrl = buildDownloadUrl(apkUrl, mirrorPrefix);
                for (int redirects = 0; redirects < 6; redirects++) {
                    conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    int code = conn.getResponseCode();
                    if (code == 301 || code == 302 || code == 307 || code == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        conn = null;
                        if (loc == null || loc.isEmpty()) throw new IOException("Empty redirect");
                        currentUrl = new URL(new URL(currentUrl), loc).toString();
                        continue;
                    }
                    if (code != 200) throw new IOException("HTTP " + code);
                    break;
                }
                if (conn == null) throw new IOException("Too many redirects");

                long total = conn.getContentLengthLong();
                try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(partFile)) {
                    byte[] buf = new byte[16384];
                    long downloaded = 0;
                    long lastUiUpdate = 0;
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (cancelled.get()) {
                            partFile.delete();
                            return;
                        }
                        out.write(buf, 0, n);
                        downloaded += n;
                        long now = System.currentTimeMillis();
                        if (now - lastUiUpdate > 200) {
                            lastUiUpdate = now;
                            long dlSnap = downloaded;
                            activity.runOnUiThread(() -> {
                                if (total > 0) {
                                    progressBar.setIndeterminate(false);
                                    progressBar.setProgress((int) ((dlSnap * 100L) / total));
                                    statusText.setText("已下载 " + formatBytes(dlSnap) + " / " + formatBytes(total));
                                } else {
                                    statusText.setText("已下载 " + formatBytes(dlSnap));
                                }
                            });
                        }
                    }
                }

                if (cancelled.get()) {
                    partFile.delete();
                    return;
                }
                if (apkFile.exists()) apkFile.delete();
                if (!partFile.renameTo(apkFile)) throw new IOException("保存安装包失败");

                PackageManager pm = activity.getPackageManager();
                PackageInfo archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
                if (archiveInfo == null || !activity.getPackageName().equals(archiveInfo.packageName)) {
                    apkFile.delete();
                    throw new IOException("安装包校验失败（包名不匹配或文件损坏）");
                }

                activity.runOnUiThread(() -> {
                    if (progressDialog.isShowing()) progressDialog.dismiss();
                    launchApkInstaller(activity, apkFile);
                });
            } catch (Exception err) {
                partFile.delete();
                if (cancelled.get()) return;
                String msg = err.getMessage() != null ? err.getMessage() : err.getClass().getSimpleName();
                activity.runOnUiThread(() -> {
                    if (progressDialog.isShowing()) progressDialog.dismiss();
                    if (activity.isFinishing() || activity.isDestroyed()) return;
                    new AlertDialog.Builder(activity)
                        .setTitle("下载更新失败")
                        .setMessage("原因：" + msg + "\n\n可尝试填写加速镜像，或改用浏览器打开 Releases 下载。")
                        .setPositiveButton("浏览器打开", (d, w) -> {
                            try { activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(htmlUrl))); }
                            catch (Exception ignored) {}
                        })
                        .setNegativeButton("关闭", null)
                        .show();
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "learnharness-apk-download").start();
    }

    private static void launchApkInstaller(Activity activity, File apkFile) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(activity)
                .setTitle("需要安装权限")
                .setMessage("请在系统设置中允许 LearnHarness 安装未知应用，授权后返回点击「立即安装」。")
                .setPositiveButton("前往授权", (d, w) -> {
                    try {
                        Intent permIntent = new Intent(
                            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:" + activity.getPackageName())
                        );
                        activity.startActivity(permIntent);
                    } catch (Exception ignored) {}
                })
                .setNeutralButton("已授权，立即安装", (d, w) -> launchApkInstaller(activity, apkFile))
                .setNegativeButton("取消", null)
                .show();
            return;
        }
        Intent install = new Intent(Intent.ACTION_VIEW);
        install.setDataAndType(ApkFileProvider.uriFor(apkFile), "application/vnd.android.package-archive");
        install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        activity.startActivity(install);
    }

    private static void openBatterySettings(Activity activity) {
        try {
            Intent intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            activity.startActivity(intent);
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(fallback);
            } catch (Exception ignored) {
                Toast.makeText(activity, "请在系统设置 → 应用管理 → LearnHarness → 省电策略中设为无限制", Toast.LENGTH_LONG).show();
            }
        }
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
