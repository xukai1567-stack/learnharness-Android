package ai.learnharness.android;

import android.app.*;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.zip.*;
import org.json.*;

public class RuntimeService extends Service {
    private static final String TAG = "LearnHarness";
    public static final String ACTION_CANCEL_LIBRARY_PARSE = "ai.learnharness.android.ACTION_CANCEL_LIBRARY_PARSE";
    public static final String EXTRA_CANCEL_JOB_IDS = "ai.learnharness.android.EXTRA_CANCEL_JOB_IDS";
    static final String LIBRARY_MANAGE_PATH = "/library";
    private static final String EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing";
    private static final int PROGRESS_SEGMENT_COLOR = 0xFF4F46E5;
    private static final int REQ_OPEN_OPS = 1;
    private static final int REQ_OPEN_APP = 2;
    private static final int REQ_CANCEL_PARSE = 3;
    private static final int REQ_OPEN_LIBRARY = 4;
    static volatile String origin, token, failure;
    static volatile boolean ready;
    private static volatile boolean activityVisible;
    private static volatile RuntimeService instance;
    private Process process;
    private AndroidDemoRunner demos;
    private volatile boolean stopping;
    private final Handler idleHandler = new Handler(Looper.getMainLooper());
    private final Runnable idleCheck = this::checkIdleAndStop;
    private final Runnable progressPoll = this::pollLibraryProgress;
    private PendingIntent openOpsPendingIntent;
    private PendingIntent openLibraryPendingIntent;
    private final Set<String> trackedActiveJobIds = new HashSet<>();
    private final Set<String> cancellingJobIds = new HashSet<>();
    private static final long IDLE_GRACE_MS = 10 * 60 * 1000L;
    private static final long ACTIVE_RECHECK_MS = 60 * 1000L;
    private static final long PROGRESS_ACTIVE_MS = 3000L;
    private static final long PROGRESS_IDLE_MS = 12000L;
    private static final long PROGRESS_CANCEL_SETTLE_MS = 500L;
    private static final long PROCESS_STOP_GRACE_MS = 1500L;

    private static boolean isActiveJobState(String state) {
        return "queued_upload".equals(state) || "uploading".equals(state)
            || "queued_parse".equals(state) || "parsing".equals(state)
            || "downloading".equals(state) || "indexing".equals(state);
    }

    static String formatShortProgressText(int percent, int activeCount) {
        int clamped = Math.max(0, Math.min(100, percent));
        if (activeCount > 1) {
            return activeCount + "份 " + clamped + "%";
        }
        return clamped + "%";
    }

    static Set<String> extractActiveJobIds(String jobsJson) {
        Set<String> activeIds = new LinkedHashSet<>();
        for (JobSummary job : parseJobSummaries(jobsJson)) {
            if (isActiveJobState(job.state) && !job.id.isEmpty()) {
                activeIds.add(job.id);
            }
        }
        return activeIds;
    }

    static ParseBatchOutcome classifyFinishedJobsJson(Set<String> trackedIds, String jobsJson) {
        if (trackedIds == null || trackedIds.isEmpty()) return ParseBatchOutcome.NONE;
        Map<String, String> states = new HashMap<>();
        for (JobSummary job : parseJobSummaries(jobsJson)) {
            if (!job.id.isEmpty()) states.put(job.id, job.state);
        }
        return classifyJobStates(trackedIds, states);
    }

    private static ParseBatchOutcome classifyJobStates(Set<String> trackedIds, Map<String, String> statesById) {
        if (trackedIds == null || trackedIds.isEmpty() || statesById == null || statesById.isEmpty()) {
            return ParseBatchOutcome.NONE;
        }
        int completed = 0;
        int failed = 0;
        for (String id : trackedIds) {
            String st = statesById.get(id);
            if ("completed".equals(st)) completed++;
            else if ("failed".equals(st)) failed++;
        }
        if (completed > 0 && failed > 0) return ParseBatchOutcome.COMPLETED_PARTIAL;
        if (completed > 0) return ParseBatchOutcome.COMPLETED;
        if (failed > 0) return ParseBatchOutcome.FAILED;
        return ParseBatchOutcome.NONE;
    }

    private static final class JobSummary {
        final String id;
        final String state;

        JobSummary(String id, String state) {
            this.id = id;
            this.state = state;
        }
    }

    private static List<JobSummary> parseJobSummaries(String jobsJson) {
        List<JobSummary> result = new ArrayList<>();
        if (jobsJson == null || jobsJson.isEmpty()) return result;
        try {
            Object parsed = new SimpleJsonParser(jobsJson).parseRoot();
            if (!(parsed instanceof Map<?, ?>)) return result;
            Object jobsObj = ((Map<?, ?>) parsed).get("jobs");
            if (!(jobsObj instanceof List<?>)) return result;
            for (Object item : (List<?>) jobsObj) {
                if (!(item instanceof Map<?, ?>)) continue;
                Map<?, ?> jobMap = (Map<?, ?>) item;
                Object idVal = jobMap.get("id");
                Object stateVal = jobMap.get("state");
                String id = idVal instanceof String ? ((String) idVal).trim() : "";
                String state = stateVal instanceof String ? (String) stateVal : "";
                result.add(new JobSummary(id, state));
            }
        } catch (IllegalArgumentException ignored) {
            return new ArrayList<>();
        }
        return result;
    }

    private static final class SimpleJsonParser {
        private final String input;
        private int pos;

        SimpleJsonParser(String input) {
            this.input = input;
        }

        Object parseRoot() {
            Object value = readValue();
            skipWhitespace();
            if (pos != input.length()) throw new IllegalArgumentException("Trailing JSON content");
            return value;
        }

        private void skipWhitespace() {
            while (pos < input.length()) {
                char c = input.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        private Object readValue() {
            skipWhitespace();
            if (pos >= input.length()) throw new IllegalArgumentException("Unexpected end of JSON");
            char c = input.charAt(pos);
            if (c == '{') return readObject();
            if (c == '[') return readArray();
            if (c == '"') return readString();
            if (c == 't' && input.startsWith("true", pos)) { pos += 4; return Boolean.TRUE; }
            if (c == 'f' && input.startsWith("false", pos)) { pos += 5; return Boolean.FALSE; }
            if (c == 'n' && input.startsWith("null", pos)) { pos += 4; return null; }
            if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
            throw new IllegalArgumentException("Unexpected char: " + c);
        }

        private Map<String, Object> readObject() {
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == '}') { pos++; return map; }
            while (true) {
                skipWhitespace();
                if (pos >= input.length() || input.charAt(pos) != '"') throw new IllegalArgumentException("Expected key");
                String key = readString();
                skipWhitespace();
                if (pos >= input.length() || input.charAt(pos) != ':') throw new IllegalArgumentException("Expected ':'");
                pos++;
                map.put(key, readValue());
                skipWhitespace();
                if (pos >= input.length()) throw new IllegalArgumentException("Unterminated object");
                char next = input.charAt(pos++);
                if (next == '}') return map;
                if (next != ',') throw new IllegalArgumentException("Expected ',' or '}'");
            }
        }

        private List<Object> readArray() {
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == ']') { pos++; return list; }
            while (true) {
                list.add(readValue());
                skipWhitespace();
                if (pos >= input.length()) throw new IllegalArgumentException("Unterminated array");
                char next = input.charAt(pos++);
                if (next == ']') return list;
                if (next != ',') throw new IllegalArgumentException("Expected ',' or ']'");
            }
        }

        private String readString() {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < input.length()) {
                char c = input.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= input.length()) throw new IllegalArgumentException("Unterminated escape");
                    char esc = input.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > input.length()) throw new IllegalArgumentException("Invalid unicode escape");
                            sb.append((char) Integer.parseInt(input.substring(pos, pos + 4), 16));
                            pos += 4;
                            break;
                        default: throw new IllegalArgumentException("Invalid escape: " + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Number readNumber() {
            int start = pos;
            if (input.charAt(pos) == '-') pos++;
            while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            if (pos < input.length() && input.charAt(pos) == '.') {
                pos++;
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            }
            if (pos < input.length() && (input.charAt(pos) == 'e' || input.charAt(pos) == 'E')) {
                pos++;
                if (pos < input.length() && (input.charAt(pos) == '+' || input.charAt(pos) == '-')) pos++;
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            }
            return Double.parseDouble(input.substring(start, pos));
        }
    }

    static String buildCancelJobPath(String jobId) {
        String encoded = URLEncoder.encode(jobId, StandardCharsets.UTF_8).replace("+", "%20");
        return "/api/library/jobs/" + encoded;
    }

    static List<String> resolveCancelTargetJobIds(List<String> intentBoundIds, Set<String> currentActiveIds) {
        if (intentBoundIds == null || intentBoundIds.isEmpty() || currentActiveIds == null || currentActiveIds.isEmpty()) {
            return Collections.emptyList();
        }
        Set<String> targets = new LinkedHashSet<>();
        for (String rawId : intentBoundIds) {
            if (rawId == null) continue;
            String id = rawId.trim();
            if (!id.isEmpty() && currentActiveIds.contains(id)) {
                targets.add(id);
            }
        }
        return targets.isEmpty() ? Collections.emptyList() : new ArrayList<>(targets);
    }

    enum ProgressActionKind {
        NONE,
        CANCEL_SINGLE,
        MANAGE_MULTIPLE
    }

    static final class ProgressActionSpec {
        final ProgressActionKind kind;
        final String label;
        final List<String> boundJobIds;
        final String targetPath;

        ProgressActionSpec(ProgressActionKind kind, String label, List<String> boundJobIds, String targetPath) {
            this.kind = kind;
            this.label = label;
            this.boundJobIds = boundJobIds;
            this.targetPath = targetPath;
        }
    }

    static ProgressActionSpec resolveProgressAction(Collection<String> activeJobIds) {
        List<String> sanitized = sanitizeJobIds(activeJobIds);
        if (sanitized.isEmpty()) {
            return new ProgressActionSpec(ProgressActionKind.NONE, "", Collections.emptyList(), null);
        }
        if (sanitized.size() == 1) {
            return new ProgressActionSpec(
                ProgressActionKind.CANCEL_SINGLE,
                "取消解析",
                Collections.unmodifiableList(sanitized),
                null
            );
        }
        return new ProgressActionSpec(
            ProgressActionKind.MANAGE_MULTIPLE,
            "管理任务 (" + sanitized.size() + ")",
            Collections.emptyList(),
            LIBRARY_MANAGE_PATH
        );
    }

    private static List<String> sanitizeJobIds(Collection<String> rawIds) {
        if (rawIds == null || rawIds.isEmpty()) return Collections.emptyList();
        Set<String> unique = new LinkedHashSet<>();
        for (String rawId : rawIds) {
            if (rawId == null) continue;
            String id = rawId.trim();
            if (!id.isEmpty()) unique.add(id);
        }
        return unique.isEmpty() ? Collections.emptyList() : new ArrayList<>(unique);
    }

    static boolean shouldUsePromotedLiveUpdate(int sdkInt, boolean canPostPromoted) {
        return sdkInt >= 36 && canPostPromoted;
    }

    private static boolean canPostPromotedNotifications(NotificationManager nm) {
        if (Build.VERSION.SDK_INT < 36 || nm == null) return false;
        try {
            java.lang.reflect.Method method = NotificationManager.class.getMethod("canPostPromotedNotifications");
            Object result = method.invoke(nm);
            return Boolean.TRUE.equals(result);
        } catch (Throwable error) {
            Log.w(TAG, "Unable to query promoted notification eligibility", error);
            return false;
        }
    }

    private Notification buildDefaultNotification() {
        return new Notification.Builder(this, "runtime_v2")
            .setSmallIcon(ai.learnharness.android.R.drawable.ic_stat_learnharness)
            .setContentTitle("LearnHarness 运行中")
            .setContentText("点此打开运维面板（重启 / 日志 / 恢复悬浮球）")
            .addAction(new Notification.Action.Builder(null, "运维面板", openOpsPendingIntent).build())
            .setContentIntent(openOpsPendingIntent)
            .setOngoing(true)
            .build();
    }

    private Notification buildCancellingNotification() {
        return new Notification.Builder(this, "runtime_v2")
            .setSmallIcon(ai.learnharness.android.R.drawable.ic_stat_learnharness)
            .setContentTitle("正在取消解析…")
            .setContentText("正在通知后台停止教材解析任务")
            .setProgress(100, 0, true)
            .addAction(new Notification.Action.Builder(null, "运维面板", openOpsPendingIntent).build())
            .setContentIntent(openOpsPendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build();
    }

    private static boolean applyLiveUpdateProgressStyle(Notification.Builder builder, int clampedProgress, int activeCount) {
        if (Build.VERSION.SDK_INT < 36) return false;
        try {
            Notification.ProgressStyle style = new Notification.ProgressStyle()
                .setProgress(clampedProgress)
                .setStyledByProgress(true)
                .addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(PROGRESS_SEGMENT_COLOR));
            builder.setStyle(style);
            builder.setShortCriticalText(formatShortProgressText(clampedProgress, activeCount));
            Bundle extras = new Bundle();
            extras.putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true);
            builder.addExtras(extras);
            try {
                java.lang.reflect.Method setPromoted = Notification.Builder.class.getMethod("setRequestPromotedOngoing", boolean.class);
                setPromoted.invoke(builder, true);
            } catch (NoSuchMethodException ignored) {
                // Android 36 SDK requests Live Update promotion via EXTRA_REQUEST_PROMOTED_ONGOING.
            }
            return true;
        } catch (Throwable error) {
            Log.w(TAG, "Falling back to standard progress notification", error);
            return false;
        }
    }

    private PendingIntent buildCancelSingleJobPendingIntent(List<String> boundJobIds) {
        Intent cancelIntent = new Intent(this, RuntimeService.class)
            .setAction(ACTION_CANCEL_LIBRARY_PARSE)
            .putStringArrayListExtra(EXTRA_CANCEL_JOB_IDS, new ArrayList<>(boundJobIds));
        return PendingIntent.getService(
            this,
            REQ_CANCEL_PARSE,
            cancelIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );
    }

    private Notification buildProgressNotification(int activeCount, List<String> activeJobIds, int progress, String message) {
        int clamped = Math.max(0, Math.min(100, progress));
        int displayCount = Math.max(activeCount, activeJobIds != null ? activeJobIds.size() : 0);
        String title = displayCount > 1
            ? "MinerU 正在解析 " + displayCount + " 份教材 (" + clamped + "%)"
            : "MinerU 正在解析教材 (" + clamped + "%)";
        String body = (message != null && !message.isEmpty()) ? message : "后台解析进行中，请勿强制停止应用";
        Notification.Builder builder = new Notification.Builder(this, "runtime_v2")
            .setSmallIcon(ai.learnharness.android.R.drawable.ic_stat_learnharness)
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(openOpsPendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true);

        ProgressActionSpec actionSpec = resolveProgressAction(activeJobIds);
        if (actionSpec.kind == ProgressActionKind.CANCEL_SINGLE && displayCount <= 1) {
            builder.addAction(new Notification.Action.Builder(
                null,
                actionSpec.label,
                buildCancelSingleJobPendingIntent(actionSpec.boundJobIds)
            ).build());
        } else if (actionSpec.kind == ProgressActionKind.MANAGE_MULTIPLE || displayCount > 1) {
            String manageLabel = actionSpec.kind == ProgressActionKind.MANAGE_MULTIPLE
                ? actionSpec.label
                : "管理任务 (" + displayCount + ")";
            builder.addAction(new Notification.Action.Builder(null, manageLabel, openLibraryPendingIntent).build());
        }
        builder.addAction(new Notification.Action.Builder(null, "运维面板", openOpsPendingIntent).build());

        NotificationManager nm = getSystemService(NotificationManager.class);
        boolean canPromote = canPostPromotedNotifications(nm);
        boolean styledLiveUpdate = shouldUsePromotedLiveUpdate(Build.VERSION.SDK_INT, canPromote)
            && applyLiveUpdateProgressStyle(builder, clamped, displayCount);
        if (!styledLiveUpdate) {
            builder.setProgress(100, clamped, false);
        }
        return builder.build();
    }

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
        Intent opsIntent = new Intent(this, MainActivity.class).putExtra(MainActivity.EXTRA_OPEN_OPS, true);
        openOpsPendingIntent = PendingIntent.getActivity(this, REQ_OPEN_OPS, opsIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Intent libraryIntent = new Intent(this, MainActivity.class).putExtra(MainActivity.EXTRA_INITIAL_PATH, LIBRARY_MANAGE_PATH);
        openLibraryPendingIntent = PendingIntent.getActivity(this, REQ_OPEN_LIBRARY, libraryIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        startForeground(1, buildDefaultNotification());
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

    interface JsonEndpoint {
        JSONObject get(String path) throws Exception;
    }

    enum ParseBatchOutcome {
        NONE,
        COMPLETED,
        COMPLETED_PARTIAL,
        FAILED
    }

    static boolean isRuntimeIdle(JsonEndpoint endpoint) {
        try {
            JSONObject chats = endpoint.get("/api/chats");
            JSONArray rows = chats.optJSONArray("chats");
            if (rows == null) return false;
            for (int i = 0; i < rows.length(); i++) {
                if (rows.getJSONObject(i).optBoolean("busy")) return false;
            }
            JSONObject activity = endpoint.get("/api/activity");
            JSONArray jobs = activity.optJSONArray("jobs");
            JSONArray extractions = activity.optJSONArray("extractions");
            if (jobs == null || jobs.length() > 0) return false;
            if (extractions == null || extractions.length() > 0) return false;

            JSONObject libJobs = endpoint.get("/api/library/jobs");
            JSONArray jobsArr = libJobs.optJSONArray("jobs");
            if (jobsArr == null) return false;
            for (int i = 0; i < jobsArr.length(); i++) {
                if (isActiveJobState(jobsArr.getJSONObject(i).optString("state"))) return false;
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    static ParseBatchOutcome classifyFinishedJobs(Set<String> trackedIds, JSONArray jobsArr) {
        if (trackedIds == null || trackedIds.isEmpty() || jobsArr == null) return ParseBatchOutcome.NONE;
        Map<String, String> states = new HashMap<>();
        for (int i = 0; i < jobsArr.length(); i++) {
            JSONObject j = jobsArr.optJSONObject(i);
            if (j == null) continue;
            String id = j.optString("id", "");
            if (!id.isEmpty()) states.put(id, j.optString("state", ""));
        }
        return classifyJobStates(trackedIds, states);
    }

    private void checkIdleAndStop() {
        if (stopping || !ready) return;
        new Thread(() -> {
            boolean idle = isRuntimeIdle(this::getJson);
            if (idle && !activityVisible) {
                Log.i(TAG, "Stopping idle local runtime");
                stopSelf();
            } else {
                idleHandler.postDelayed(idleCheck, ACTIVE_RECHECK_MS);
            }
        }, "learnharness-idle-check").start();
    }

    private void pollLibraryProgress() {
        if (stopping || !ready) return;
        new Thread(() -> {
            boolean queryOk = false;
            JSONArray jobsArr = null;
            int activeCount = 0;
            int totalProgress = 0;
            String firstMessage = "";
            Set<String> currentActiveIds = new LinkedHashSet<>();
            try {
                JSONObject libJobs = getJson("/api/library/jobs");
                jobsArr = libJobs.optJSONArray("jobs");
                if (jobsArr != null) {
                    queryOk = true;
                    for (int i = 0; i < jobsArr.length(); i++) {
                        JSONObject j = jobsArr.getJSONObject(i);
                        if (isActiveJobState(j.optString("state"))) {
                            activeCount++;
                            totalProgress += j.optInt("progress", 0);
                            if (firstMessage.isEmpty()) firstMessage = j.optString("message", "");
                            String id = j.optString("id", "");
                            if (!id.isEmpty()) currentActiveIds.add(id);
                        }
                    }
                }
            } catch (Exception ignored) {}

            final boolean ok = queryOk;
            final JSONArray finalJobsArr = jobsArr;
            final int count = activeCount;
            final int avgProgress = count > 0 ? Math.round((float) totalProgress / count) : 0;
            final String msg = firstMessage;
            idleHandler.post(() -> {
                if (stopping) return;
                if (!ok) {
                    idleHandler.postDelayed(progressPoll, !trackedActiveJobIds.isEmpty() ? PROGRESS_ACTIVE_MS : PROGRESS_IDLE_MS);
                    return;
                }
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) {
                    if (count > 0) {
                        trackedActiveJobIds.addAll(currentActiveIds);
                        if (!cancellingJobIds.isEmpty() && cancellingJobIds.containsAll(currentActiveIds)) {
                            nm.notify(1, buildCancellingNotification());
                        } else {
                            cancellingJobIds.retainAll(currentActiveIds);
                            nm.notify(1, buildProgressNotification(count, new ArrayList<>(currentActiveIds), avgProgress, msg));
                        }
                    } else if (!trackedActiveJobIds.isEmpty()) {
                        ParseBatchOutcome outcome = classifyFinishedJobs(trackedActiveJobIds, finalJobsArr);
                        trackedActiveJobIds.clear();
                        cancellingJobIds.clear();
                        nm.notify(1, buildDefaultNotification());
                        if (outcome != ParseBatchOutcome.NONE) {
                            PendingIntent openApp = PendingIntent.getActivity(
                                this, REQ_OPEN_APP, new Intent(this, MainActivity.class),
                                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                            );
                            String title;
                            String text;
                            if (outcome == ParseBatchOutcome.COMPLETED_PARTIAL) {
                                title = "教材解析部分完成";
                                text = "部分任务解析失败，请返回课程资料库查看详情";
                            } else if (outcome == ParseBatchOutcome.FAILED) {
                                title = "教材解析失败";
                                text = "点击返回 LearnHarness 查看错误详情并重试";
                            } else {
                                title = "教材解析已完成";
                                text = "点击返回 LearnHarness 查看课程资料库";
                            }
                            nm.notify(2, new Notification.Builder(this, "runtime_v2")
                                .setSmallIcon(ai.learnharness.android.R.drawable.ic_stat_learnharness)
                                .setContentTitle(title)
                                .setContentText(text)
                                .setContentIntent(openApp)
                                .setAutoCancel(true)
                                .build());
                        }
                    } else if (!cancellingJobIds.isEmpty()) {
                        cancellingJobIds.clear();
                        nm.notify(1, buildDefaultNotification());
                    }
                }
                idleHandler.postDelayed(progressPoll, count > 0 ? PROGRESS_ACTIVE_MS : PROGRESS_IDLE_MS);
            });
        }, "learnharness-progress-poll").start();
    }

    private void cancelBoundLibraryJobs(List<String> boundJobIds) {
        if (stopping || !ready) return;
        final List<String> intentBoundIds = sanitizeJobIds(boundJobIds);
        if (intentBoundIds.isEmpty()) return;

        final Set<String> trackedSnapshot = new LinkedHashSet<>(trackedActiveJobIds);
        final List<String> immediateTargets = resolveCancelTargetJobIds(intentBoundIds, trackedSnapshot);
        if (!immediateTargets.isEmpty()) {
            cancellingJobIds.addAll(immediateTargets);
            if (trackedActiveJobIds.isEmpty() || cancellingJobIds.containsAll(trackedActiveJobIds)) {
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) {
                    nm.notify(1, buildCancellingNotification());
                }
            }
        }
        new Thread(() -> {
            Set<String> liveActiveIds = trackedSnapshot;
            try {
                liveActiveIds = extractActiveJobIds(getRaw("/api/library/jobs"));
            } catch (IOException ignored) {
                // Fall back to tracked active IDs, still strictly intersected with intentBoundIds.
            }
            List<String> targets = resolveCancelTargetJobIds(intentBoundIds, liveActiveIds);
            boolean allSucceeded = true;
            for (String jobId : targets) {
                if (!postCancelJob(jobId)) {
                    allSucceeded = false;
                }
            }
            final boolean cancelOk = allSucceeded;
            final List<String> attempted = targets;
            idleHandler.post(() -> {
                if (stopping) return;
                if (!cancelOk) {
                    cancellingJobIds.removeAll(attempted);
                } else if (!attempted.isEmpty()) {
                    cancellingJobIds.addAll(attempted);
                } else {
                    cancellingJobIds.removeAll(immediateTargets);
                }
                idleHandler.removeCallbacks(progressPoll);
                idleHandler.postDelayed(progressPoll, PROGRESS_CANCEL_SETTLE_MS);
            });
        }, "learnharness-cancel-parse").start();
    }

    private String getRaw(String path) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(origin + path).openConnection();
        try {
            connection.setRequestProperty("Cookie", "lh_android=" + token);
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            if (connection.getResponseCode() != 200) throw new IOException("status unavailable");
            try (InputStream input = connection.getInputStream()) {
                return new String(input.readAllBytes(), StandardCharsets.UTF_8);
            }
        } finally { connection.disconnect(); }
    }

    private JSONObject getJson(String path) throws IOException, org.json.JSONException {
        return new JSONObject(getRaw(path));
    }

    private boolean postCancelJob(String jobId) {
        String currentOrigin = origin;
        String currentToken = token;
        if (currentOrigin == null || currentToken == null || jobId == null || jobId.isEmpty()) return false;
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(currentOrigin + buildCancelJobPath(jobId)).openConnection();
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Cookie", "lh_android=" + currentToken);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(5000);
            connection.setDoOutput(true);
            byte[] payload = "{\"action\":\"cancel\"}".getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            int code = connection.getResponseCode();
            return code >= 200 && code < 300;
        } catch (IOException error) {
            Log.w(TAG, "Failed to cancel library job " + jobId + ": " + error.getMessage());
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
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
            String lanToken = java.util.UUID.randomUUID().toString().replace("-", "");
            env.put("LH_LAN_INTERNAL_TOKEN", lanToken);
            startLanSyncService(port, lanToken);
            if (lanLoopbackBridge != null && lanLoopbackBridge.getBoundPort() > 0) {
                env.put("LH_LAN_BRIDGE_PORT", Integer.toString(lanLoopbackBridge.getBoundPort()));
            }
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
                        idleHandler.postDelayed(progressPoll, PROGRESS_ACTIVE_MS);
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

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_CANCEL_LIBRARY_PARSE.equals(intent.getAction())) {
            cancelBoundLibraryJobs(intent.getStringArrayListExtra(EXTRA_CANCEL_JOB_IDS));
        }
        return START_NOT_STICKY;
    }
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
        stopLanSyncService();
        token = null;
        super.onDestroy();
    }

    private static volatile ai.learnharness.android.lan.LanSyncService activeLanSyncService;
    private static volatile String lastLanSyncError;

    private ai.learnharness.android.lan.LanSyncService lanSyncService;
    private ai.learnharness.android.lan.LanLoopbackBridge lanLoopbackBridge;

    public static ai.learnharness.android.lan.LanSyncService getActiveLanSyncService() {
        return activeLanSyncService;
    }

    public static String getLastLanSyncError() {
        return lastLanSyncError;
    }

    public synchronized ai.learnharness.android.lan.LanSyncService getLanSyncService() {
        return lanSyncService;
    }

    public static final int DEFAULT_LAN_SYNC_PORT = 43872;
    private static final long TRANSFER_LOCK_TIMEOUT_MS = 15 * 60 * 1000L;
    private static final Object TRANSFER_LOCK_GUARD = new Object();
    private static int transferLockCount = 0;
    private static android.os.PowerManager.WakeLock transferWakeLock;
    private static android.net.wifi.WifiManager.WifiLock transferWifiLock;

    public static void acquireTransferLock(android.content.Context ctx) {
        if (ctx == null) return;
        synchronized (TRANSFER_LOCK_GUARD) {
            if (transferLockCount == 0) {
                try {
                    android.os.PowerManager pm = (android.os.PowerManager) ctx.getApplicationContext().getSystemService(android.content.Context.POWER_SERVICE);
                    if (pm != null) {
                        transferWakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "LearnHarness:LanTransfer");
                        transferWakeLock.setReferenceCounted(false);
                        transferWakeLock.acquire(TRANSFER_LOCK_TIMEOUT_MS);
                    }
                } catch (Throwable ignored) {}
                try {
                    android.net.wifi.WifiManager wm = (android.net.wifi.WifiManager) ctx.getApplicationContext().getSystemService(android.content.Context.WIFI_SERVICE);
                    if (wm != null) {
                        transferWifiLock = wm.createWifiLock(android.net.wifi.WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "LearnHarness:LanTransferWifi");
                        transferWifiLock.setReferenceCounted(false);
                        transferWifiLock.acquire();
                    }
                } catch (Throwable ignored) {}
            }
            transferLockCount++;
        }
    }

    public static void releaseTransferLock() {
        synchronized (TRANSFER_LOCK_GUARD) {
            if (transferLockCount > 0) {
                transferLockCount--;
            }
            if (transferLockCount == 0) {
                releaseTransferLockImmediate();
            }
        }
    }

    private static void releaseTransferLockImmediate() {
        synchronized (TRANSFER_LOCK_GUARD) {
            transferLockCount = 0;
            if (transferWakeLock != null) {
                try {
                    if (transferWakeLock.isHeld()) transferWakeLock.release();
                } catch (Throwable ignored) {}
                transferWakeLock = null;
            }
            if (transferWifiLock != null) {
                try {
                    if (transferWifiLock.isHeld()) transferWifiLock.release();
                } catch (Throwable ignored) {}
                transferWifiLock = null;
            }
        }
    }

    private synchronized void startLanSyncService(int nodePort, String lanToken) {
        stopLanSyncService();
        lastLanSyncError = null;
        try {
            lanSyncService = new ai.learnharness.android.lan.LanSyncService(this, nodePort, lanToken);
            try {
                lanSyncService.start(DEFAULT_LAN_SYNC_PORT);
            } catch (java.io.IOException bindError) {
                android.util.Log.w(TAG, "Port " + DEFAULT_LAN_SYNC_PORT + " unavailable, falling back to ephemeral port", bindError);
                try {
                    lanSyncService.stop();
                } catch (Throwable ignored) {}
                lanSyncService = new ai.learnharness.android.lan.LanSyncService(this, nodePort, lanToken);
                lanSyncService.start(0);
            }
            activeLanSyncService = lanSyncService;
            lanLoopbackBridge = new ai.learnharness.android.lan.LanLoopbackBridge(this, lanSyncService, lanToken);
            lanLoopbackBridge.start();
        } catch (Throwable error) {
            android.util.Log.e(TAG, "Failed to start LanSyncService", error);
            lastLanSyncError = error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName();
            stopLanSyncService();
        }
    }

    private synchronized void stopLanSyncService() {
        activeLanSyncService = null;
        if (lanLoopbackBridge != null) {
            lanLoopbackBridge.stop();
            lanLoopbackBridge = null;
        }
        if (lanSyncService != null) {
            lanSyncService.stop();
            lanSyncService = null;
        }
        releaseTransferLockImmediate();
    }
}
