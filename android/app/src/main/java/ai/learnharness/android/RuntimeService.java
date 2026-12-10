package ai.learnharness.android;

import android.app.*;
import android.content.Intent;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.zip.*;
import org.json.*;

public class RuntimeService extends Service {
    private static final String TAG = "LearnHarness";
    static volatile String origin, token, failure;
    static volatile boolean ready;
    private static volatile boolean activityVisible;
    private static volatile RuntimeService instance;
    private Process process;
    private AndroidDemoRunner demos;
    private volatile boolean stopping;
    private final Handler idleHandler = new Handler(Looper.getMainLooper());
    private final Runnable idleCheck = this::checkIdleAndStop;
    private static final long IDLE_GRACE_MS = 10 * 60 * 1000L;
    private static final long ACTIVE_RECHECK_MS = 60 * 1000L;
    private static final long PROCESS_STOP_GRACE_MS = 1500L;

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        failure = null;
        ready = false;
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel("runtime_v2", "学习服务与运维面板", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setSound(null, null);
        channel.enableVibration(false);
        manager.createNotificationChannel(channel);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Intent opsIntent = new Intent(this, MainActivity.class).putExtra(MainActivity.EXTRA_OPEN_OPS, true);
        PendingIntent openOps = PendingIntent.getActivity(this, 1, opsIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        startForeground(1, new Notification.Builder(this, "runtime_v2").setSmallIcon(ai.learnharness.android.R.drawable.ic_stat_learnharness)
            .setContentTitle("LearnHarness 运行中").setContentText("点此打开运维面板（重启 / 日志 / 恢复悬浮球）")
            .addAction(new Notification.Action.Builder(null, "运维面板", openOps).build())
            .setContentIntent(openOps).setOngoing(true).build());
        new Thread(this::startRuntime, "learnharness-runtime").start();
    }

    static void requestIdleStop() {
        activityVisible = false;
        RuntimeService service = instance;
        if (service != null) {
            service.idleHandler.removeCallbacks(service.idleCheck);
            service.idleHandler.postDelayed(service.idleCheck, IDLE_GRACE_MS);
        }
    }

    static void cancelIdleStop() {
        activityVisible = true;
        RuntimeService service = instance;
        if (service != null) service.idleHandler.removeCallbacks(service.idleCheck);
    }

    private void checkIdleAndStop() {
        if (stopping || !ready) return;
        new Thread(() -> {
            boolean idle = false;
            try {
                JSONObject chats = getJson("/api/chats");
                JSONArray rows = chats.optJSONArray("chats");
                idle = rows != null;
                for (int i = 0; idle && i < rows.length(); i++) idle = !rows.getJSONObject(i).optBoolean("busy");
                JSONObject activity = getJson("/api/activity");
                idle &= activity.optJSONArray("jobs") != null && activity.optJSONArray("jobs").length() == 0;
                idle &= activity.optJSONArray("extractions") != null && activity.optJSONArray("extractions").length() == 0;
            } catch (Exception ignored) { /* Stay alive if the status check is uncertain. */ }
            if (idle && !activityVisible) {
                Log.i(TAG, "Stopping idle local runtime");
                stopSelf();
            } else {
                idleHandler.postDelayed(idleCheck, ACTIVE_RECHECK_MS);
            }
        }, "learnharness-idle-check").start();
    }

    private JSONObject getJson(String path) throws IOException, org.json.JSONException {
        HttpURLConnection connection = (HttpURLConnection) new URL(origin + path).openConnection();
        try {
            connection.setRequestProperty("Cookie", "lh_android=" + token);
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            if (connection.getResponseCode() != 200) throw new IOException("status unavailable");
            try (InputStream input = connection.getInputStream()) {
                return new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
            }
        } finally { connection.disconnect(); }
    }

    private static String readLogTail(File logFile, int maxBytes) {
        if (logFile == null || !logFile.isFile()) return "";
        try (RandomAccessFile raf = new RandomAccessFile(logFile, "r")) {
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

    private void startRuntime() {
        File logFile = new File(getCacheDir(), "runtime.log");
        try {
            Log.i(TAG, "Preparing LearnHarness runtime");
            File server = installServer();
            File profile = new File(getFilesDir(), "profile");
            if (!profile.isDirectory() && !profile.mkdirs()) throw new IOException("Cannot create learning storage");
            byte[] random = new byte[32];
            new SecureRandom().nextBytes(random);
            StringBuilder hex = new StringBuilder();
            for (byte value : random) hex.append(String.format("%02x", value & 255));
            token = hex.toString();
            String demoSocket = "lh-demo-" + token;
            demos = new AndroidDemoRunner(this, demoSocket);
            int port = 43871; // Keep WebView localStorage at the same origin across restarts.
            origin = "http://127.0.0.1:" + port;
            String nativeDir = getApplicationInfo().nativeLibraryDir;
            ProcessBuilder builder = new ProcessBuilder(nativeDir + "/libnode.so", "--max-old-space-size=768", new File(server, "entry.cjs").getPath());
            builder.directory(server);
            Map<String, String> env = builder.environment();
            env.put("LD_LIBRARY_PATH", nativeDir);
            env.put("LH_NATIVE_DIR", nativeDir);
            env.put("LH_ANDROID_TOKEN", token);
            env.put("LH_ANDROID_DEMO_SOCKET", demoSocket);
            env.put("HOSTNAME", "127.0.0.1");
            env.put("PORT", Integer.toString(port));
            env.put("HOME", profile.getPath());
            env.put("TMPDIR", getCacheDir().getPath());
            env.put("LH_DATA_DIR", new File(profile, "data").getPath());
            env.put("LH_LIBRARY_DIR", new File(profile, "library").getPath());
            env.put("LH_AUTH_FILE", new File(profile, "auth.json").getPath());
            env.put("NODE_EXTRA_CA_CERTS", new File(server, "cert.pem").getPath());
            env.put("NEXT_TELEMETRY_DISABLED", "1");
            builder.redirectErrorStream(true).redirectOutput(logFile);
            synchronized (this) {
                if (stopping) return;
                process = builder.start();
            }
            Log.i(TAG, "Spawned local Node server on port " + port);
            long deadline = System.currentTimeMillis() + 90000;
            while (!stopping && process.isAlive() && System.currentTimeMillis() < deadline) {
                HttpURLConnection connection = null;
                try {
                    connection = (HttpURLConnection) new URL(origin + "/api/settings").openConnection();
                    connection.setRequestProperty("Cookie", "lh_android=" + token);
                    connection.setConnectTimeout(1000);
                    connection.setReadTimeout(2000);
                    if (connection.getResponseCode() == 200) {
                        ready = true;
                        Log.i(TAG, "Local server ready");
                        break;
                    }
                } catch (IOException ignored) { /* Next is still starting. */ }
                finally { if (connection != null) connection.disconnect(); }
                Thread.sleep(250);
            }
            if (!ready && !stopping) {
                String tail = readLogTail(logFile, 600);
                if (!tail.isEmpty()) Log.e(TAG, "Runtime failed to become ready:\n" + tail);
                throw new IOException("The local server did not start. Reopen the app to retry.");
            }
            int status = process.waitFor();
            if (!stopping) {
                String tail = readLogTail(logFile, 600);
                if (!tail.isEmpty()) Log.e(TAG, "Runtime exited (" + status + "):\n" + tail);
                throw new IOException("The local server stopped (" + status + "). Reopen the app to retry.");
            }
        } catch (Exception error) {
            if (!stopping) {
                Log.e(TAG, "RuntimeService error: " + error.getMessage(), error);
                failure = error.getMessage();
                stopSelf();
            }
        }
    }

    private File installServer() throws IOException {
        String id;
        try (InputStream input = getAssets().open("runtime-id.txt")) { id = new String(input.readAllBytes(), StandardCharsets.UTF_8).trim(); }
        if (!id.matches("[0-9a-f]{64}")) throw new IOException("Invalid runtime package");
        File root = new File(getFilesDir(), "runtime");
        File target = new File(root, id);
        if (RuntimeFiles.isInstalled(target)) return target;
        if (target.exists()) deleteTree(target);
        File staging = new File(root, "installing");
        deleteTree(staging);
        if (!staging.mkdirs()) throw new IOException("Cannot unpack the app");
        try (ZipInputStream zip = new ZipInputStream(getAssets().open("server.zip"))) {
            ZipEntry entry;
            String prefix = staging.getCanonicalPath() + File.separator;
            while ((entry = zip.getNextEntry()) != null) {
                File destination = new File(staging, entry.getName());
                if (!destination.getCanonicalPath().startsWith(prefix)) throw new IOException("Invalid runtime path");
                if (entry.isDirectory()) { if (!destination.isDirectory() && !destination.mkdirs()) throw new IOException("Cannot create runtime directory"); }
                else {
                    File parent = destination.getParentFile();
                    if (!parent.isDirectory() && !parent.mkdirs()) throw new IOException("Cannot create runtime directory");
                    try (OutputStream output = new FileOutputStream(destination)) { zip.transferTo(output); }
                }
                zip.closeEntry();
            }
        }
        if (!new File(staging, "server.js").isFile()) throw new IOException("Incomplete runtime package");
        if (!new File(staging, ".ready").createNewFile() || !staging.renameTo(target)) throw new IOException("Cannot finish app installation");
        File[] older = root.listFiles();
        if (older != null) for (File old : older) if (!old.equals(target)) deleteTree(old);
        return target;
    }

    private static void deleteTree(File file) throws IOException {
        if (java.nio.file.Files.isSymbolicLink(file.toPath())) { java.nio.file.Files.delete(file.toPath()); return; }
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        if (file.exists() && !file.delete()) throw new IOException("Cannot remove incomplete runtime");
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) { return START_NOT_STICKY; }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onTimeout(int startId, int type) { failure = "Android paused the background server. Reopen LearnHarness to continue."; stopSelf(); }
    @Override public void onDestroy() {
        stopping = true;
        idleHandler.removeCallbacksAndMessages(null);
        if (instance == this) instance = null;
        ready = false;
        final Process toStop;
        synchronized (this) {
            toStop = process;
            process = null;
        }
        if (toStop != null) {
            toStop.destroy();
            new Thread(() -> {
                try {
                    if (!toStop.waitFor(PROCESS_STOP_GRACE_MS, TimeUnit.MILLISECONDS)) {
                        toStop.destroyForcibly();
                    }
                } catch (InterruptedException ignored) {
                    toStop.destroyForcibly();
                    Thread.currentThread().interrupt();
                }
            }, "learnharness-stop").start();
        }
        try { if (demos != null) demos.close(); } catch (IOException ignored) { }
        token = null;
        super.onDestroy();
    }
}
