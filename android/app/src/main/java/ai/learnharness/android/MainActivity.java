package ai.learnharness.android;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.Icon;
import android.graphics.drawable.LayerDrawable;
import android.net.Uri;
import android.os.*;
import android.util.Base64;
import android.util.Log;
import android.webkit.*;
import android.view.*;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.*;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.*;

public class MainActivity extends Activity {
    private static final String TAG = "LearnHarness";
    static final String EXTRA_OPEN_OPS = "ai.learnharness.android.OPEN_OPS";
    public static final String EXTRA_INITIAL_PATH = "lh_initial_path";
    private WebView web;
    private String pendingInitialPath;
    private LinearLayout splashContainer;
    private TextView status;
    private TextView opsHandle;
    private FrameLayout root;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService shareExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "learnharness-share-intake");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService examSyncExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "learnharness-exam-sync");
        t.setDaemon(true);
        return t;
    });
    private ValueCallback<Uri[]> fileCallback;
    private WebMessagePort exportPort;
    private PermissionRequest audioRequest;
    private String exportPath;
    private int exportPickerRequest;
    private String pendingFolderReqId;
    private boolean loaded;
    private long lastBackPressMs;
    private static final long DOUBLE_BACK_WINDOW_MS = 2000L;
    private static final int MAX_EXPORT = 25 * 1024 * 1024;
    private static final long MAX_STREAM_EXPORT = 512L * 1024 * 1024;
    private static final int MAX_BASE64_MESSAGE = (MAX_EXPORT * 4) / 3 + 4096;
    private static final int REQ_OPEN_DOCUMENT = 1;
    private static final int REQ_RECORD_AUDIO = 2;
    private static final int REQ_CREATE_DOCUMENT = 3;
    private static final int REQ_POST_NOTIFICATIONS = 4;
    private static final int REQ_OPEN_TREE = 5;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) {
            exportPath = state.getString("exportPath");
            exportPickerRequest = state.getInt("exportPickerRequest");
        }
        pruneStagedExports();
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(20, 20, 20));
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
        setContentView(root);
        splashContainer = new LinearLayout(this);
        splashContainer.setOrientation(LinearLayout.VERTICAL);
        splashContainer.setGravity(Gravity.CENTER);
        splashContainer.setPadding(64, 64, 64, 64);

        TextView brandTitle = new TextView(this);
        brandTitle.setText("LearnHarness");
        brandTitle.setTextColor(Color.rgb(245, 245, 245));
        brandTitle.setTextSize(22);
        brandTitle.setTypeface(null, android.graphics.Typeface.BOLD);
        brandTitle.setGravity(Gravity.CENTER);
        splashContainer.addView(brandTitle);

        android.widget.ProgressBar spinner = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyle);
        LinearLayout.LayoutParams spinLp = new LinearLayout.LayoutParams(-2, -2);
        spinLp.topMargin = 36;
        spinLp.bottomMargin = 28;
        splashContainer.addView(spinner, spinLp);

        status = new TextView(this);
        status.setText("正在启动 LearnHarness…\n\n首次启动会解压本地运行环境。");
        status.setTextColor(Color.rgb(163, 163, 163));
        status.setTextSize(13);
        status.setGravity(Gravity.CENTER);
        splashContainer.addView(status);

        root.addView(splashContainer, new FrameLayout.LayoutParams(-1, -1));
        attachOpsHandle();
        registerOpsShortcut();
        requestNotificationPermissionIfNeeded();
        startForegroundService(new Intent(this, RuntimeService.class));
        handler.post(this::awaitRuntime);
        if (getIntent() != null) {
            pendingInitialPath = sanitizeInitialPath(getIntent().getStringExtra(EXTRA_INITIAL_PATH));
            if (getIntent().getBooleanExtra(EXTRA_OPEN_OPS, false)) {
                handler.post(this::openOpsPanel);
            }
            if (state == null && ShareIntake.isShareIntent(getIntent())) {
                handleShareIntent(getIntent());
            }
        }
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, () -> {
            if (web == null) { handleRootBack(); return; }
            web.evaluateJavascript(
                "(() => {"
                + " if (typeof window.__lhHandleAndroidBack === 'function' && window.__lhHandleAndroidBack()) return true;"
                + " const layer = [...document.querySelectorAll('[data-lh-menu], [role=dialog], [role=menu], [data-testid=chain-table-overlay]')].filter(e=>e.getBoundingClientRect().width>0).at(-1);"
                + " if (layer) { layer.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})); return true; }"
                + " const sidebar = document.querySelector('.lh-sidebar');"
                + " if (sidebar && getComputedStyle(sidebar).position === 'fixed' && sidebar.getAttribute('aria-hidden') === 'false') { sidebar.querySelector('[aria-label=\"Close sidebar\"]')?.click(); return true; }"
                + " return false;"
                + " })()",
                consumed -> {
                    if (!"true".equals(consumed)) {
                        if (web.canGoBack()) {
                            lastBackPressMs = 0;
                            web.goBack();
                        } else {
                            handleRootBack();
                        }
                    }
                }
            );
        });
    }

    private void handleRootBack() {
        long now = SystemClock.uptimeMillis();
        if (now - lastBackPressMs <= DOUBLE_BACK_WINDOW_MS) {
            lastBackPressMs = 0;
            moveTaskToBack(true);
        } else {
            lastBackPressMs = now;
            Toast.makeText(this, "再按一次返回退至后台", Toast.LENGTH_SHORT).show();
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null) {
            if (ShareIntake.isShareIntent(intent)) {
                handleShareIntent(intent);
            } else {
                navigateToAppPath(intent.getStringExtra(EXTRA_INITIAL_PATH));
            }
            if (intent.getBooleanExtra(EXTRA_OPEN_OPS, false)) {
                handler.post(this::openOpsPanel);
            }
        }
    }

    private void navigateToAppPath(String rawPath) {
        String path = sanitizeInitialPath(rawPath);
        if (path == null) return;
        if (web != null && RuntimeService.ready && RuntimeService.origin != null) {
            pendingInitialPath = null;
            web.loadUrl(RuntimeService.origin + path);
        } else {
            pendingInitialPath = path;
        }
    }

    private void handleShareIntent(Intent intent) {
        if (!ShareIntake.isShareIntent(intent)) return;
        final Intent shareIntent = new Intent(intent);
        final Context appContext = getApplicationContext();
        shareExecutor.execute(() -> {
            try {
                ShareIntake.IntakeResult result = ShareIntake.ingest(appContext, shareIntent);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    navigateToAppPath("/share?id=" + result.batchId);
                });
            } catch (Exception error) {
                Log.w(TAG, "Share intake failed", error);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    Toast.makeText(this, "无法读取分享内容，请重试", Toast.LENGTH_SHORT).show();
                });
            }
        });
    }

    static String sanitizeInitialPath(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
        if (trimmed.indexOf('\r') >= 0 || trimmed.indexOf('\n') >= 0) return null;
        return trimmed;
    }

    private void syncExamsInBackground() {
        final Context appContext = getApplicationContext();
        if (examSyncExecutor.isShutdown()) return;
        examSyncExecutor.execute(() -> {
            try {
                ExamReminderScheduler.syncAll(appContext);
                ExamWidgetProvider.updateAllWidgets(appContext);
                ExamCalendarWidgetProvider.updateAllWidgets(appContext);
            } catch (Exception error) {
                Log.w(TAG, "Exam reminder/widget sync failed", error);
            }
        });
    }

    private void registerOpsShortcut() {
        try {
            ShortcutManager sm = getSystemService(ShortcutManager.class);
            if (sm == null) return;
            Intent intent = new Intent(this, MainActivity.class)
                .setAction(Intent.ACTION_VIEW)
                .putExtra(EXTRA_OPEN_OPS, true);
            ShortcutInfo shortcut = new ShortcutInfo.Builder(this, "open_ops_panel")
                .setShortLabel("运维面板")
                .setLongLabel("打开 LearnHarness 运维面板")
                .setIcon(Icon.createWithResource(this, R.drawable.ic_stat_learnharness))
                .setIntent(intent)
                .build();
            sm.setDynamicShortcuts(java.util.Collections.singletonList(shortcut));
        } catch (Exception ignored) {}
    }

    private boolean isNightMode() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    }

    private Drawable buildOpsHandleGlassBackground(float density, int size, boolean isNight) {
        GradientDrawable base = new GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            isNight
                ? new int[]{0xCC2A303C, 0x99181C24}
                : new int[]{0xD8FFFFFF, 0xA8F1F5F9}
        );
        base.setShape(GradientDrawable.OVAL);

        GradientDrawable topSheen = new GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            isNight
                ? new int[]{0x38FFFFFF, 0x00FFFFFF}
                : new int[]{0x80FFFFFF, 0x00FFFFFF}
        );
        topSheen.setShape(GradientDrawable.OVAL);

        GradientDrawable specularBorder = new GradientDrawable();
        specularBorder.setShape(GradientDrawable.OVAL);
        specularBorder.setColor(Color.TRANSPARENT);
        specularBorder.setStroke(
            Math.max(1, Math.round(density)),
            isNight ? 0x44FFFFFF : 0xB0FFFFFF
        );

        LayerDrawable layers = new LayerDrawable(new Drawable[]{base, topSheen, specularBorder});
        int insetH = Math.max(1, Math.round(4 * density));
        int insetTop = Math.max(1, Math.round(density));
        int insetBottom = Math.max(insetTop, size / 2);
        layers.setLayerInset(1, insetH, insetTop, insetH, insetBottom);
        return layers;
    }

    private void attachOpsHandle() {
        float density = getResources().getDisplayMetrics().density;
        int size = Math.round(46 * density);
        int margin = Math.round(14 * density);
        int bottomMargin = Math.round(96 * density);
        boolean isNight = isNightMode();

        opsHandle = new TextView(this);
        opsHandle.setText("⚙");
        opsHandle.setTextColor(isNight ? Color.argb(240, 245, 248, 255) : Color.argb(230, 30, 41, 59));
        opsHandle.setTextSize(19.5f);
        opsHandle.setGravity(Gravity.CENTER);
        opsHandle.setContentDescription("LearnHarness 运维面板");
        opsHandle.setBackground(buildOpsHandleGlassBackground(density, size, isNight));
        opsHandle.setOutlineProvider(ViewOutlineProvider.BACKGROUND);
        opsHandle.setClipToOutline(true);
        opsHandle.setAlpha(0.92f);
        opsHandle.setElevation(7 * density);

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size);
        lp.gravity = Gravity.END | Gravity.BOTTOM;
        lp.setMargins(margin, margin, margin, bottomMargin);
        opsHandle.setVisibility(OpsPanel.isFloatingHandleVisible(this) ? View.VISIBLE : View.GONE);
        opsHandle.setOnTouchListener(new View.OnTouchListener() {
            private float downRawX, downRawY, startX, startY;
            private boolean dragged;
            private final int slop = ViewConfiguration.get(MainActivity.this).getScaledTouchSlop();

            @Override public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downRawX = event.getRawX();
                        downRawY = event.getRawY();
                        startX = v.getX();
                        startY = v.getY();
                        dragged = false;
                        v.animate().cancel();
                        v.animate()
                            .scaleX(0.93f)
                            .scaleY(0.93f)
                            .alpha(0.98f)
                            .setDuration(90)
                            .setInterpolator(new DecelerateInterpolator())
                            .start();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - downRawX;
                        float dy = event.getRawY() - downRawY;
                        if (Math.hypot(dx, dy) > slop) dragged = true;
                        if (dragged) {
                            int maxX = Math.max(0, root.getWidth() - root.getPaddingLeft() - root.getPaddingRight() - v.getWidth());
                            int maxY = Math.max(0, root.getHeight() - root.getPaddingTop() - root.getPaddingBottom() - v.getHeight());
                            v.setX(Math.max(0, Math.min(maxX, startX + dx)));
                            v.setY(Math.max(0, Math.min(maxY, startY + dy)));
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        if (!dragged && event.getActionMasked() == MotionEvent.ACTION_UP) {
                            v.animate()
                                .scaleX(1.0f)
                                .scaleY(1.0f)
                                .alpha(0.92f)
                                .setDuration(180)
                                .setInterpolator(new OvershootInterpolator(2.0f))
                                .start();
                            v.performClick();
                            openOpsPanel();
                        } else if (dragged) {
                            int contentW = root.getWidth() - root.getPaddingLeft() - root.getPaddingRight();
                            float targetX = (v.getX() + v.getWidth() / 2f < contentW / 2f)
                                ? margin : Math.max(margin, contentW - v.getWidth() - margin);
                            v.animate()
                                .x(targetX)
                                .scaleX(1.0f)
                                .scaleY(1.0f)
                                .alpha(0.92f)
                                .setDuration(180)
                                .setInterpolator(new OvershootInterpolator(1.2f))
                                .start();
                        } else {
                            v.animate()
                                .scaleX(1.0f)
                                .scaleY(1.0f)
                                .alpha(0.92f)
                                .setDuration(180)
                                .setInterpolator(new OvershootInterpolator(2.0f))
                                .start();
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
        root.addView(opsHandle, lp);
    }

    private void openOpsPanel() {
        OpsPanel.show(this, new OpsPanel.Actions() {
            @Override public void onRestartRuntime() { restartRuntime(); }
            @Override public void onToggleFloatingHandle(boolean visible) {
                if (opsHandle != null) opsHandle.setVisibility(visible ? View.VISIBLE : View.GONE);
            }
        });
    }

    private void restartRuntime() {
        if (isFinishing() || isDestroyed()) return;
        Toast.makeText(this, "正在重启本地服务…", Toast.LENGTH_SHORT).show();
        handler.removeCallbacksAndMessages(null);
        if (exportPort != null) { exportPort.close(); exportPort = null; }
        if (web != null) { root.removeView(web); web.destroy(); web = null; }
        loaded = false;
        status.setText("正在重启本地服务…");
        status.setVisibility(View.VISIBLE);
        stopService(new Intent(this, RuntimeService.class));
        handler.postDelayed(() -> {
            if (isFinishing() || isDestroyed()) return;
            startForegroundService(new Intent(this, RuntimeService.class));
            handler.postDelayed(this::awaitRuntime, 350);
        }, 400);
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        RuntimeService.cancelIdleStop();
        syncExamsInBackground();
        if (web == null || RuntimeService.ready) return;
        loaded = false;
        root.removeView(web);
        web.destroy();
        web = null;
        status.setText("正在启动 LearnHarness…");
        status.setVisibility(View.VISIBLE);
        startForegroundService(new Intent(this, RuntimeService.class));
        handler.postDelayed(this::awaitRuntime, 250);
    }

    @Override protected void onPause() {
        super.onPause();
        syncExamsInBackground();
    }

    @Override protected void onStop() {
        super.onStop();
        RuntimeService.requestIdleStop();
    }

    private void awaitRuntime() {
        if (isFinishing() || isDestroyed()) return;
        if (RuntimeService.failure != null) {
            status.setText("LearnHarness 启动失败。\n\n" + RuntimeService.failure + "\n\n点击重试（或点右侧 ⚙ 查看日志）。");
            status.setOnClickListener(view -> {
                status.setOnClickListener(null);
                status.setText("正在启动 LearnHarness…");
                startForegroundService(new Intent(this, RuntimeService.class));
                handler.postDelayed(this::awaitRuntime, 500);
            });
        } else if (RuntimeService.ready && !loaded) {
            loaded = true;
            openApp();
        } else handler.postDelayed(this::awaitRuntime, 100);
    }

    private boolean local(Uri uri) {
        return RuntimeService.origin != null && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
            && uri.getPort() == Uri.parse(RuntimeService.origin).getPort();
    }

    private void external(Uri uri) {
        if (!"https".equals(uri.getScheme()) && !"mailto".equals(uri.getScheme())) return;
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
        catch (ActivityNotFoundException error) { Toast.makeText(this, "No app can open this link", Toast.LENGTH_LONG).show(); }
    }

    @SuppressWarnings("SetJavaScriptEnabled")
    private void openApp() {
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(20, 20, 20));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " LearnHarnessAndroid");
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setCookie(RuntimeService.origin, "lh_android=" + RuntimeService.token + "; Path=/; HttpOnly; SameSite=Strict");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                if (local(request.getUrl())) return false;
                external(request.getUrl());
                return true;
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!local(Uri.parse(url))) return;
                if (splashContainer != null) splashContainer.setVisibility(View.GONE);
                if (opsHandle != null) opsHandle.bringToFront();
                // The message port is delivered only to the app's main frame, never demo iframes.
                if (exportPort != null) exportPort.close();
                WebMessagePort[] ports = view.createWebMessageChannel();
                exportPort = ports[0];
                ports[0].setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                    @Override public void onMessage(WebMessagePort port, WebMessage message) {
                        try {
                            String raw = message.getData();
                            if (raw == null || raw.length() > MAX_BASE64_MESSAGE) {
                                Toast.makeText(MainActivity.this, "Exports are limited to 25 MB", Toast.LENGTH_LONG).show();
                                return;
                            }
                            JSONObject payload = new JSONObject(raw);
                            if ("openOps".equals(payload.optString("type"))) {
                                runOnUiThread(MainActivity.this::openOpsPanel);
                                return;
                            }
                            if ("pickFolder".equals(payload.optString("type"))) {
                                final String reqId = payload.optString("reqId");
                                runOnUiThread(() -> launchFolderPicker(reqId));
                                return;
                            }
                            if ("lanShowQr".equals(payload.optString("type"))) {
                                final String reqId = payload.optString("reqId");
                                handleLanShowQrRequest(reqId);
                                return;
                            }
                            if ("lanScanQr".equals(payload.optString("type"))) {
                                final String reqId = payload.optString("reqId");
                                runOnUiThread(() -> launchLanQrScanWithReq(reqId));
                                return;
                            }
                            if ("lanPeerAction".equals(payload.optString("type"))) {
                                handleLanPeerAction(payload.optString("action"), payload.optString("peerKeyId"));
                                return;
                            }
                            if ("syncExams".equals(payload.optString("type"))) {
                                syncExamsInBackground();
                                return;
                            }
                            String name = payload.getString("name");
                            String mime = payload.optString("mime", "application/octet-stream");
                            byte[] bytes;
                            if (payload.has("base64")) {
                                bytes = Base64.decode(payload.getString("base64"), Base64.DEFAULT);
                            } else {
                                bytes = payload.getString("text").getBytes(StandardCharsets.UTF_8);
                            }
                            saveDocument(name, mime, bytes);
                        } catch (JSONException | IllegalArgumentException error) {
                            Toast.makeText(MainActivity.this, "Cannot handle native bridge request", Toast.LENGTH_LONG).show();
                        }
                    }
                });
                String nonce = java.util.UUID.randomUUID().toString();
                view.evaluateJavascript(
                    "window.addEventListener('message', function receive(e) { "
                        + "if(e.data !== " + JSONObject.quote(nonce) + " || !e.ports[0]) return; "
                        + "window.removeEventListener('message', receive); "
                        + "const port=e.ports[0]; "
                        + "const pending=new Map(); "
                        + "port.onmessage=ev=>{ try{ const msg=JSON.parse(ev.data); if((msg.type==='folderResult'||msg.type==='bridgeResult')&&pending.has(msg.reqId)){ const cb=pending.get(msg.reqId); pending.delete(msg.reqId); if(msg.error) cb.reject(new Error(msg.error)); else cb.resolve(msg.result!==undefined?msg.result:(msg.path||null)); } }catch{} }; "
                        + "window.lhAndroidSaveText=(name,text,mime)=>port.postMessage(JSON.stringify({name,text,mime})); "
                        + "window.lhAndroidSaveBase64=(name,base64,mime)=>port.postMessage(JSON.stringify({name,base64,mime})); "
                        + "window.lhAndroidOpenOps=()=>port.postMessage(JSON.stringify({type:'openOps'})); "
                        + "window.lhAndroidPickFolder=()=>new Promise((resolve,reject)=>{ const reqId=String(Date.now())+'-'+Math.random().toString(36).slice(2); pending.set(reqId,{resolve,reject}); port.postMessage(JSON.stringify({type:'pickFolder',reqId})); }); "
                        + "window.lhAndroidLanShowQr=()=>new Promise((resolve,reject)=>{ const reqId=String(Date.now())+'-'+Math.random().toString(36).slice(2); pending.set(reqId,{resolve,reject}); port.postMessage(JSON.stringify({type:'lanShowQr',reqId})); }); "
                        + "window.lhAndroidLanScanQr=()=>new Promise((resolve,reject)=>{ const reqId=String(Date.now())+'-'+Math.random().toString(36).slice(2); pending.set(reqId,{resolve,reject}); port.postMessage(JSON.stringify({type:'lanScanQr',reqId})); }); "
                        + "window.lhAndroidLanPeerAction=(action,peerKeyId)=>port.postMessage(JSON.stringify({type:'lanPeerAction',action,peerKeyId})); "
                        + "window.lhAndroidSyncExams=()=>port.postMessage(JSON.stringify({type:'syncExams'})); "
                        + "});",
                    ignored -> view.postWebMessage(new WebMessage(nonce, new WebMessagePort[]{ports[1]}), Uri.parse(RuntimeService.origin)));
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    Log.w(TAG, "Main frame load error: " + error.getErrorCode() + " " + error.getDescription());
                    status.setVisibility(View.VISIBLE);
                    status.setText("本地页面加载失败，点击重试。");
                    status.setOnClickListener(v -> {
                        if (RuntimeService.ready) web.reload();
                        else {
                            loaded = false;
                            root.removeView(web);
                            web.destroy();
                            web = null;
                            startForegroundService(new Intent(MainActivity.this, RuntimeService.class));
                            handler.postDelayed(MainActivity.this::awaitRuntime, 500);
                        }
                    });
                }
            }
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (isFinishing() || isDestroyed()) return true;
                Log.w(TAG, "WebView render process gone (didCrash=" + detail.didCrash() + ")");
                recoverRenderer();
                return true;
            }
        });
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> {
            if (!local(Uri.parse(url))) return;
            new Thread(() -> {
                HttpURLConnection connection = null;
                File staged = null;
                try {
                    connection = (HttpURLConnection) new URL(url).openConnection();
                    connection.setRequestProperty("Cookie", CookieManager.getInstance().getCookie(RuntimeService.origin));
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(10000);
                    connection.setReadTimeout(60000);
                    if (connection.getResponseCode() != 200 || connection.getContentLengthLong() > MAX_STREAM_EXPORT) throw new IOException("Cannot download this file");
                    staged = File.createTempFile("learnharness-export-", ".tmp", getCacheDir());
                    long total = 0;
                    byte[] buf = new byte[64 * 1024];
                    try (InputStream input = connection.getInputStream(); OutputStream output = new FileOutputStream(staged)) {
                        int read;
                        while ((read = input.read(buf)) != -1) {
                            total += read;
                            if (total > MAX_STREAM_EXPORT) throw new IOException("Export too large");
                            output.write(buf, 0, read);
                        }
                    }
                    String name = URLUtil.guessFileName(url, disposition, mime);
                    File readyFile = staged;
                    staged = null;
                    runOnUiThread(() -> launchCreateDocument(name, mime, readyFile));
                } catch (IOException error) {
                    if (staged != null) staged.delete();
                    runOnUiThread(() -> Toast.makeText(this, "Export failed. Try again.", Toast.LENGTH_LONG).show());
                } finally { if (connection != null) connection.disconnect(); }
            }, "learnharness-export").start();
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(intent, REQ_OPEN_DOCUMENT); }
                catch (ActivityNotFoundException error) { fileCallback.onReceiveValue(null); fileCallback = null; }
                return true;
            }
            @Override public void onPermissionRequest(PermissionRequest request) {
                if (!local(request.getOrigin()) || !java.util.Arrays.equals(request.getResources(), new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE})) { request.deny(); return; }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                else { audioRequest = request; requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO); }
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest request) { if (audioRequest == request) audioRequest = null; }
            @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture, Message result) {
                if (!gesture) return false;
                WebView popup = new WebView(MainActivity.this);
                popup.setWebViewClient(new WebViewClient() {
                    @Override public boolean shouldOverrideUrlLoading(WebView child, WebResourceRequest request) {
                        if (local(request.getUrl()) || "about".equals(request.getUrl().getScheme())) return false;
                        external(request.getUrl());
                        handler.post(child::destroy);
                        return true;
                    }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(popup);
                result.sendToTarget();
                return true;
            }
        });
        root.addView(web, 0, new FrameLayout.LayoutParams(-1, -1));
        if (opsHandle != null) opsHandle.bringToFront();
        String initialPath = pendingInitialPath;
        pendingInitialPath = null;
        web.loadUrl(initialPath != null ? RuntimeService.origin + initialPath : RuntimeService.origin);
    }

    private void launchFolderPicker(String reqId) {
        if (isFinishing() || isDestroyed()) { replyFolderResult(reqId, null, "Activity unavailable"); return; }
        if (pendingFolderReqId != null) { replyFolderResult(reqId, null, "Another folder import is in progress"); return; }
        pendingFolderReqId = reqId;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        try { startActivityForResult(intent, REQ_OPEN_TREE); }
        catch (ActivityNotFoundException error) {
            pendingFolderReqId = null;
            replyFolderResult(reqId, null, "No folder picker app is installed");
        }
    }

    private void replyFolderResult(String reqId, String path, String error) {
        if (exportPort == null || reqId == null) return;
        try {
            JSONObject msg = new JSONObject().put("type", "folderResult").put("reqId", reqId);
            if (path != null) msg.put("path", path);
            if (error != null) msg.put("error", error);
            exportPort.postMessage(new WebMessage(msg.toString()));
        } catch (JSONException ignored) {}
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(code, permissions, grants);
        if (code == REQ_RECORD_AUDIO && audioRequest != null) {
            if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) audioRequest.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else audioRequest.deny();
            audioRequest = null;
        }
    }

    static Uri[] parseDocumentPickerResult(int resultCode, Intent data) {
        if (resultCode != RESULT_OK || data == null) return null;
        ClipData clip = data.getClipData();
        if (clip != null && clip.getItemCount() > 0) {
            List<Uri> uris = new ArrayList<>(clip.getItemCount());
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
            return uris.isEmpty() ? null : uris.toArray(new Uri[0]);
        }
        return WebChromeClient.FileChooserParams.parseResult(resultCode, data);
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == REQ_OPEN_DOCUMENT && fileCallback != null) {
            fileCallback.onReceiveValue(parseDocumentPickerResult(result, data));
            fileCallback = null;
        }
        if (code == REQ_OPEN_TREE && pendingFolderReqId != null) {
            final String reqId = pendingFolderReqId;
            pendingFolderReqId = null;
            if (result != RESULT_OK || data == null || data.getData() == null) {
                replyFolderResult(reqId, null, null);
                return;
            }
            final Uri treeUri = data.getData();
            new Thread(() -> {
                try {
                    FolderImporter.Result imported = FolderImporter.importTree(this, treeUri);
                    runOnUiThread(() -> {
                        Toast.makeText(this, "已导入文件夹（" + imported.copiedFiles + " 个文件）", Toast.LENGTH_SHORT).show();
                        replyFolderResult(reqId, imported.path, null);
                    });
                } catch (Exception error) {
                    Log.e(TAG, "Folder import failed", error);
                    runOnUiThread(() -> replyFolderResult(reqId, null, "导入文件夹失败，请重试"));
                }
            }, "learnharness-folder-import").start();
        }
        if (code == REQ_LAN_QR_SCAN && pendingLanScanReqId != null) {
            final String reqId = pendingLanScanReqId;
            pendingLanScanReqId = null;
            if (result != RESULT_OK || data == null) {
                replyBridgeResult(reqId, null, null);
                return;
            }
            String raw = data.getStringExtra(ai.learnharness.android.lan.LanQrActivity.EXTRA_QR_PAYLOAD);
            if (raw == null || raw.trim().isEmpty()) {
                replyBridgeResult(reqId, null, "未识别到有效的配对二维码");
                return;
            }
            try {
                ai.learnharness.android.lan.LanPairingManager.PairingPayload payload =
                        ai.learnharness.android.lan.LanPairingManager.parseQrPayload(raw.trim());
                ai.learnharness.android.lan.LanSyncService svc = RuntimeService.getActiveLanSyncService();
                if (svc == null) {
                    replyBridgeResult(reqId, null, "LAN 同步服务未启动");
                    return;
                }
                new Thread(() -> {
                    try {
                        ai.learnharness.android.lan.LanSyncClient client =
                                new ai.learnharness.android.lan.LanSyncClient(
                                        svc.getIdentityManager(),
                                        svc.getPairingManager());
                        ai.learnharness.android.lan.LanSyncClient.PairResult pairRes =
                                client.pairWithPeer(
                                        payload.candidates,
                                        payload.port,
                                        payload.peerKeyId,
                                        payload.token,
                                        android.os.Build.MODEL,
                                        svc.getBoundPort());
                        if (!pairRes.paired) {
                            String errMsg = pairRes.error != null ? pairRes.error : "无法连接对方设备";
                            runOnUiThread(() -> replyBridgeResult(reqId, null, "局域网配对失败: " + errMsg));
                            return;
                        }
                        JSONObject normalized = new JSONObject();
                        normalized.put("peerKeyId", payload.peerKeyId);
                        normalized.put("deviceName",
                                pairRes.deviceName != null && !pairRes.deviceName.isEmpty()
                                        ? pairRes.deviceName
                                        : payload.deviceName);
                        normalized.put("fingerprint", payload.peerKeyId);
                        normalized.put("host", pairRes.host);
                        normalized.put("port", pairRes.port);
                        normalized.put("paired", true);
                        runOnUiThread(() -> replyBridgeResult(reqId, normalized.toString(), null));
                    } catch (Exception error) {
                        String msg = error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName();
                        runOnUiThread(() -> replyBridgeResult(reqId, null, "局域网配对异常: " + msg));
                    }
                }).start();
            } catch (Exception error) {
                replyBridgeResult(reqId, null, "配对码格式无效: " + error.getMessage());
            }
            return;
        }
        if (code == exportPickerRequest && code == REQ_CREATE_DOCUMENT) {
            File staged = exportPath == null ? null : new File(exportPath);
            exportPath = null;
            exportPickerRequest = 0;
            if (result == RESULT_OK && data != null && data.getData() != null && staged != null && staged.isFile()) {
                Uri destination = data.getData();
                new Thread(() -> {
                    try (InputStream input = new FileInputStream(staged); OutputStream output = getContentResolver().openOutputStream(destination, "wt")) {
                        if (output == null) throw new IOException("No destination");
                        input.transferTo(output);
                        runOnUiThread(() -> Toast.makeText(this, "文件已保存", Toast.LENGTH_SHORT).show());
                    } catch (IOException error) { runOnUiThread(() -> Toast.makeText(this, "保存失败，请重试。", Toast.LENGTH_LONG).show()); }
                    finally { staged.delete(); }
                }, "learnharness-save").start();
            } else if (staged != null) staged.delete();
        }
    }

    private void saveDocument(String name, String mime, byte[] bytes) {
        if (isFinishing() || isDestroyed()) return;
        if (exportPath != null) {
            Toast.makeText(this, "Finish the current export first", Toast.LENGTH_SHORT).show();
            return;
        }
        if (bytes.length > MAX_EXPORT) { Toast.makeText(this, "Exports are limited to 25 MB", Toast.LENGTH_LONG).show(); return; }
        File staged;
        try {
            staged = File.createTempFile("learnharness-export-", ".tmp", getCacheDir());
            try (OutputStream output = new FileOutputStream(staged)) { output.write(bytes); }
        } catch (IOException error) { Toast.makeText(this, "Could not prepare the export. Check free storage and try again.", Toast.LENGTH_LONG).show(); return; }
        launchCreateDocument(name, mime, staged);
    }

    private void launchCreateDocument(String name, String mime, File staged) {
        if (isFinishing() || isDestroyed() || exportPath != null) {
            staged.delete();
            if (exportPath != null) Toast.makeText(this, "Finish the current export first", Toast.LENGTH_SHORT).show();
            return;
        }
        exportPath = staged.getAbsolutePath();
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime == null || !mime.contains("/") ? "application/octet-stream" : mime)
            .putExtra(Intent.EXTRA_TITLE, name.replaceAll("[/\\\\\\p{Cntrl}]", "_").substring(0, Math.min(128, name.length())));
        exportPickerRequest = REQ_CREATE_DOCUMENT;
        try { startActivityForResult(intent, REQ_CREATE_DOCUMENT); }
        catch (ActivityNotFoundException error) { staged.delete(); exportPath = null; exportPickerRequest = 0; Toast.makeText(this, "No document app is installed", Toast.LENGTH_LONG).show(); }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        state.putString("exportPath", exportPath);
        state.putInt("exportPickerRequest", exportPickerRequest);
        super.onSaveInstanceState(state);
    }

    private void recoverRenderer() {
        if (fileCallback != null) { fileCallback.onReceiveValue(null); fileCallback = null; }
        if (audioRequest != null) { audioRequest.deny(); audioRequest = null; }
        if (exportPort != null) { exportPort.close(); exportPort = null; }
        if (web != null) { root.removeView(web); web.destroy(); web = null; }
        loaded = false;
        status.setText("LearnHarness 正在恢复页面…");
        if (splashContainer != null) splashContainer.setVisibility(View.VISIBLE);
        if (!RuntimeService.ready) startForegroundService(new Intent(this, RuntimeService.class));
        handler.removeCallbacksAndMessages(null);
        handler.post(this::awaitRuntime);
    }

    private void pruneStagedExports() {
        File[] files = getCacheDir().listFiles((dir, name) -> name.startsWith("learnharness-export-"));
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - 24L * 60 * 60 * 1000;
        for (File file : files) if (!file.getAbsolutePath().equals(exportPath) && file.lastModified() < cutoff) file.delete();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        shareExecutor.shutdown();
        examSyncExecutor.shutdown();
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        if (audioRequest != null) audioRequest.deny();
        if (exportPort != null) exportPort.close();
        if (web != null) { root.removeView(web); web.destroy(); }
        super.onDestroy();
    }

    public static final int REQ_LAN_QR_SCAN = 4102;
    private String pendingLanScanReqId;

    private void replyBridgeResult(String reqId, String result, String error) {
        if (exportPort == null || reqId == null) return;
        try {
            JSONObject msg = new JSONObject();
            msg.put("type", "bridgeResult");
            msg.put("reqId", reqId);
            if (result != null) msg.put("result", result);
            if (error != null) msg.put("error", error);
            exportPort.postMessage(new WebMessage(msg.toString()));
        } catch (Exception ignored) {}
    }

    private void handleLanShowQrRequest(String reqId) {
        new Thread(() -> {
            ai.learnharness.android.lan.LanSyncService svc = RuntimeService.getActiveLanSyncService();
            if (svc == null) {
                String err = RuntimeService.getLastLanSyncError();
                replyBridgeResult(reqId, null, "局域网服务未就绪" + (err != null ? " (" + err + ")" : ""));
                return;
            }
            try {
                String qrPayload = svc.createPairingQrJson();
                runOnUiThread(() -> launchLanQrShow(qrPayload));
                replyBridgeResult(reqId, qrPayload, null);
            } catch (Exception error) {
                replyBridgeResult(reqId, null, "生成配对二维码失败: " + error.getMessage());
            }
        }, "learnharness-lan-qr").start();
    }

    private void handleLanPeerAction(String action, String peerKeyId) {
        ai.learnharness.android.lan.LanSyncService svc = RuntimeService.getActiveLanSyncService();
        if (svc == null) return;
        if ("pause".equals(action)) svc.pause();
        else if ("resume".equals(action)) svc.resume();
        else if ("revoke".equals(action)) {
            if (peerKeyId != null && !peerKeyId.isEmpty()) {
                svc.getPairingManager().removePairedPeer(peerKeyId);
            } else {
                svc.revokeAll();
            }
        }
    }

    private void launchLanQrScanWithReq(String reqId) {
        if (isFinishing() || isDestroyed()) {
            replyBridgeResult(reqId, null, "Activity unavailable");
            return;
        }
        pendingLanScanReqId = reqId;
        launchLanQrScan();
    }

    public void launchLanQrScan() {
        Intent intent = new Intent(this, ai.learnharness.android.lan.LanQrActivity.class);
        intent.putExtra(ai.learnharness.android.lan.LanQrActivity.EXTRA_MODE,
                ai.learnharness.android.lan.LanQrActivity.MODE_SCAN);
        startActivityForResult(intent, REQ_LAN_QR_SCAN);
    }

    public void launchLanQrShow(String qrPayload) {
        Intent intent = new Intent(this, ai.learnharness.android.lan.LanQrActivity.class);
        intent.putExtra(ai.learnharness.android.lan.LanQrActivity.EXTRA_MODE,
                ai.learnharness.android.lan.LanQrActivity.MODE_SHOW);
        intent.putExtra(ai.learnharness.android.lan.LanQrActivity.EXTRA_QR_PAYLOAD, qrPayload);
        startActivity(intent);
    }
}
