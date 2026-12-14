package ai.learnharness.android;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class ExamReminderScheduler {
    private static final String TAG = "LearnHarness";

    static final String ACTION_EXAM_REMINDER = "ai.learnharness.android.ACTION_EXAM_REMINDER";
    static final String ACTION_WIDGET_REFRESH = "ai.learnharness.android.ACTION_WIDGET_REFRESH";
    static final String ACTION_EXAM_SYNC_RETRY = "ai.learnharness.android.ACTION_EXAM_SYNC_RETRY";

    static final String EXTRA_EXAM_ID = "exam_id";
    static final String EXTRA_EXAM_TITLE = "exam_title";
    static final String EXTRA_EXAM_DATE = "exam_date";
    static final String EXTRA_EXAM_TIME = "exam_time";
    static final String EXTRA_EXAM_LOCATION = "exam_location";
    static final String EXTRA_TRIGGER_KIND = "trigger_kind";
    static final String EXTRA_REMINDER_DAYS = "reminder_days";

    private static final String PREFS_NAME = "lh_exam_reminders";
    private static final String KEY_SCHEDULED_CODES = "scheduled_codes";
    private static final String KEY_SCHEDULED_SIGNATURES = "scheduled_signatures";
    private static final String KEY_RETRY_COUNT = "sync_retry_count";
    private static final int WIDGET_REFRESH_REQ_CODE = 900001;
    private static final int SYNC_RETRY_REQ_CODE = 900002;
    private static final int MAX_SCHEDULED_ALARMS = 60;
    static final int MAX_SYNC_RETRIES = 3;
    static final long[] RETRY_BACKOFF_MS = { 15_000L, 60_000L, 180_000L };

    private static final Object SYNC_LOCK = new Object();

    private ExamReminderScheduler() {}

    static final class PlannedAlarm {
        final int requestCode;
        final ExamStoreReader.ReminderTrigger trigger;
        final long triggerMs;
        final String signature;

        PlannedAlarm(int requestCode, ExamStoreReader.ReminderTrigger trigger, long triggerMs, String signature) {
            this.requestCode = requestCode;
            this.trigger = trigger;
            this.triggerMs = triggerMs;
            this.signature = signature;
        }
    }

    static final class SyncDiff {
        final Set<Integer> toCancel;
        final Set<Integer> toSchedule;

        SyncDiff(Set<Integer> toCancel, Set<Integer> toSchedule) {
            this.toCancel = Collections.unmodifiableSet(toCancel);
            this.toSchedule = Collections.unmodifiableSet(toSchedule);
        }
    }

    static final class SyncPlan {
        final boolean preserveExisting;
        final SyncDiff diff;
        final Map<Integer, String> nextSignatures;
        final Map<Integer, PlannedAlarm> plannedAlarms;
        final long retryDelayMs;
        final int nextRetryCount;

        SyncPlan(
            boolean preserveExisting,
            SyncDiff diff,
            Map<Integer, String> nextSignatures,
            Map<Integer, PlannedAlarm> plannedAlarms,
            long retryDelayMs,
            int nextRetryCount
        ) {
            this.preserveExisting = preserveExisting;
            this.diff = diff;
            this.nextSignatures = Collections.unmodifiableMap(nextSignatures);
            this.plannedAlarms = Collections.unmodifiableMap(plannedAlarms);
            this.retryDelayMs = retryDelayMs;
            this.nextRetryCount = nextRetryCount;
        }
    }

    public static void syncAll(Context context) {
        syncAll(context, false);
    }

    public static void syncAll(Context context, boolean forceReschedule) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        AlarmManager alarmManager = appContext.getSystemService(AlarmManager.class);
        if (alarmManager == null) return;

        synchronized (SYNC_LOCK) {
            // Read and validate the new snapshot FIRST before cancelling any existing alarms.
            ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(appContext);
            SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            Map<Integer, String> previousSignatures = loadStoredSignatures(prefs);
            int currentRetryCount = prefs.getInt(KEY_RETRY_COUNT, 0);

            LocalDateTime now = LocalDateTime.now();
            ZoneId zone = ZoneId.systemDefault();
            SyncPlan plan = planSync(readResult, previousSignatures, currentRetryCount, now, zone, forceReschedule);

            if (plan.preserveExisting) {
                Log.w(
                    TAG,
                    "Preserving existing exam alarms due to store read error ("
                        + readResult.status + ": " + readResult.error + ")"
                );
                if (plan.retryDelayMs > 0) {
                    prefs.edit().putInt(KEY_RETRY_COUNT, plan.nextRetryCount).apply();
                    scheduleSyncRetry(appContext, alarmManager, System.currentTimeMillis() + plan.retryDelayMs);
                }
                return;
            }

            cancelSyncRetry(appContext, alarmManager);

            for (int reqCode : plan.diff.toCancel) {
                PendingIntent existing = PendingIntent.getBroadcast(
                    appContext,
                    reqCode,
                    new Intent(appContext, ExamReminderReceiver.class).setAction(ACTION_EXAM_REMINDER),
                    PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE
                );
                if (existing != null) {
                    alarmManager.cancel(existing);
                    existing.cancel();
                }
            }

            for (int reqCode : plan.diff.toSchedule) {
                PlannedAlarm alarm = plan.plannedAlarms.get(reqCode);
                if (alarm == null) continue;
                ExamStoreReader.ReminderTrigger trigger = alarm.trigger;
                Intent intent = new Intent(appContext, ExamReminderReceiver.class)
                    .setAction(ACTION_EXAM_REMINDER)
                    .putExtra(EXTRA_EXAM_ID, trigger.exam.id)
                    .putExtra(EXTRA_EXAM_TITLE, trigger.exam.title)
                    .putExtra(EXTRA_EXAM_DATE, trigger.exam.date)
                    .putExtra(EXTRA_EXAM_TIME, trigger.exam.time)
                    .putExtra(EXTRA_EXAM_LOCATION, trigger.exam.location)
                    .putExtra(EXTRA_TRIGGER_KIND, trigger.kind)
                    .putExtra(EXTRA_REMINDER_DAYS, trigger.exam.reminderDays);
                PendingIntent pi = PendingIntent.getBroadcast(
                    appContext,
                    reqCode,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
                alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, alarm.triggerMs, pi);
            }

            saveStoredSignatures(prefs, plan.nextSignatures);
            scheduleWidgetRefresh(appContext, alarmManager, readResult.exams, now, zone);
        }
    }

    static SyncPlan planSync(
        ExamStoreReader.ReadResult readResult,
        Map<Integer, String> previousSignatures,
        int currentRetryCount,
        LocalDateTime now,
        ZoneId zone,
        boolean forceReschedule
    ) {
        Map<Integer, String> prev = previousSignatures == null
            ? Collections.emptyMap()
            : new HashMap<>(previousSignatures);

        if (readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED) {
            int safeRetries = Math.max(0, currentRetryCount);
            long retryDelayMs = -1L;
            int nextRetryCount = safeRetries;
            if (safeRetries < MAX_SYNC_RETRIES) {
                retryDelayMs = RETRY_BACKOFF_MS[Math.min(safeRetries, RETRY_BACKOFF_MS.length - 1)];
                nextRetryCount = safeRetries + 1;
            }
            return new SyncPlan(
                true,
                new SyncDiff(Collections.emptySet(), Collections.emptySet()),
                prev,
                Collections.emptyMap(),
                retryDelayMs,
                nextRetryCount
            );
        }

        List<ExamStoreReader.ReminderTrigger> allTriggers = new ArrayList<>();
        for (ExamStoreReader.ExamItem exam : readResult.exams) {
            allTriggers.addAll(ExamStoreReader.computeReminderTriggers(exam, now));
        }
        allTriggers.sort(Comparator.comparing(t -> t.triggerTime));

        Map<Integer, PlannedAlarm> plannedAlarms = new LinkedHashMap<>();
        Map<Integer, String> nextSignatures = new LinkedHashMap<>();
        int count = Math.min(allTriggers.size(), MAX_SCHEDULED_ALARMS);
        for (int i = 0; i < count; i++) {
            ExamStoreReader.ReminderTrigger trigger = allTriggers.get(i);
            int reqCode = requestCodeFor(trigger.exam.id, trigger.kind);
            if (plannedAlarms.containsKey(reqCode)) continue;
            long triggerMs = trigger.triggerTime.atZone(zone).toInstant().toEpochMilli();
            String sig = buildTriggerSignature(trigger, triggerMs);
            plannedAlarms.put(reqCode, new PlannedAlarm(reqCode, trigger, triggerMs, sig));
            nextSignatures.put(reqCode, sig);
        }

        SyncDiff diff = computeSyncDiff(prev, nextSignatures, forceReschedule);
        return new SyncPlan(false, diff, nextSignatures, plannedAlarms, -1L, 0);
    }

    static SyncDiff computeSyncDiff(
        Map<Integer, String> previousSignatures,
        Map<Integer, String> desiredSignatures,
        boolean forceReschedule
    ) {
        Map<Integer, String> prev = previousSignatures == null ? Collections.emptyMap() : previousSignatures;
        Map<Integer, String> desired = desiredSignatures == null ? Collections.emptyMap() : desiredSignatures;

        Set<Integer> toCancel = new LinkedHashSet<>();
        for (Integer code : prev.keySet()) {
            if (!desired.containsKey(code)) {
                toCancel.add(code);
            }
        }

        Set<Integer> toSchedule = new LinkedHashSet<>();
        for (Map.Entry<Integer, String> entry : desired.entrySet()) {
            Integer code = entry.getKey();
            String desiredSig = entry.getValue();
            if (forceReschedule || !desiredSig.equals(prev.get(code))) {
                toSchedule.add(code);
            }
        }

        return new SyncDiff(toCancel, toSchedule);
    }

    static String buildTriggerSignature(ExamStoreReader.ReminderTrigger trigger, long triggerMs) {
        return triggerMs
            + "|" + nullToEmpty(trigger.exam.id)
            + "|" + nullToEmpty(trigger.kind)
            + "|" + nullToEmpty(trigger.exam.title)
            + "|" + nullToEmpty(trigger.exam.date)
            + "|" + nullToEmpty(trigger.exam.time)
            + "|" + nullToEmpty(trigger.exam.location)
            + "|" + trigger.exam.reminderDays;
    }

    private static Map<Integer, String> loadStoredSignatures(SharedPreferences prefs) {
        Map<Integer, String> map = new HashMap<>();
        Set<String> oldCodes = prefs.getStringSet(KEY_SCHEDULED_CODES, null);
        if (oldCodes != null) {
            for (String codeStr : oldCodes) {
                try {
                    map.put(Integer.parseInt(codeStr), "");
                } catch (NumberFormatException ignored) {}
            }
        }
        Set<String> sigEntries = prefs.getStringSet(KEY_SCHEDULED_SIGNATURES, null);
        if (sigEntries != null) {
            for (String entry : sigEntries) {
                int eq = entry.indexOf('=');
                if (eq <= 0) continue;
                try {
                    int code = Integer.parseInt(entry.substring(0, eq));
                    map.put(code, entry.substring(eq + 1));
                } catch (NumberFormatException ignored) {}
            }
        }
        return map;
    }

    private static void saveStoredSignatures(SharedPreferences prefs, Map<Integer, String> signatures) {
        Set<String> codes = new HashSet<>();
        Set<String> sigEntries = new HashSet<>();
        for (Map.Entry<Integer, String> entry : signatures.entrySet()) {
            String codeStr = Integer.toString(entry.getKey());
            codes.add(codeStr);
            sigEntries.add(codeStr + "=" + entry.getValue());
        }
        prefs.edit()
            .putStringSet(KEY_SCHEDULED_CODES, codes)
            .putStringSet(KEY_SCHEDULED_SIGNATURES, sigEntries)
            .putInt(KEY_RETRY_COUNT, 0)
            .apply();
    }

    private static void scheduleSyncRetry(Context appContext, AlarmManager alarmManager, long triggerAtMs) {
        Intent retryIntent = new Intent(appContext, ExamReminderReceiver.class)
            .setAction(ACTION_EXAM_SYNC_RETRY);
        PendingIntent retryPi = PendingIntent.getBroadcast(
            appContext,
            SYNC_RETRY_REQ_CODE,
            retryIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, retryPi);
    }

    private static void cancelSyncRetry(Context appContext, AlarmManager alarmManager) {
        PendingIntent existing = PendingIntent.getBroadcast(
            appContext,
            SYNC_RETRY_REQ_CODE,
            new Intent(appContext, ExamReminderReceiver.class).setAction(ACTION_EXAM_SYNC_RETRY),
            PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE
        );
        if (existing != null) {
            alarmManager.cancel(existing);
            existing.cancel();
        }
    }

    private static void scheduleWidgetRefresh(
        Context appContext,
        AlarmManager alarmManager,
        List<ExamStoreReader.ExamItem> exams,
        LocalDateTime now,
        ZoneId zone
    ) {
        Intent refreshIntent = new Intent(appContext, ExamReminderReceiver.class)
            .setAction(ACTION_WIDGET_REFRESH);
        PendingIntent refreshPi = PendingIntent.getBroadcast(
            appContext,
            WIDGET_REFRESH_REQ_CODE,
            refreshIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        if (exams == null || exams.isEmpty()) {
            alarmManager.cancel(refreshPi);
            return;
        }
        LocalDateTime nextBoundary = ExamStoreReader.computeNextWidgetRefreshTime(exams, now);
        long triggerMs = nextBoundary.atZone(zone).toInstant().toEpochMilli();
        alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerMs, refreshPi);
    }

    static int requestCodeFor(String examId, String kind) {
        int hash = ((examId == null ? "" : examId) + ":" + (kind == null ? "" : kind)).hashCode();
        int positive = hash & 0x7fffffff;
        int bounded = 100000 + (positive % 700000);
        return (bounded == WIDGET_REFRESH_REQ_CODE || bounded == SYNC_RETRY_REQ_CODE) ? bounded + 2 : bounded;
    }

    private static String nullToEmpty(String s) {
        return s == null ? "" : s;
    }
}
