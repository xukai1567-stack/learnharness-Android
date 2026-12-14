package ai.learnharness.android;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

public final class ExamReminderScheduler {
    static final String ACTION_EXAM_REMINDER = "ai.learnharness.android.ACTION_EXAM_REMINDER";
    static final String ACTION_WIDGET_REFRESH = "ai.learnharness.android.ACTION_WIDGET_REFRESH";

    static final String EXTRA_EXAM_ID = "exam_id";
    static final String EXTRA_EXAM_TITLE = "exam_title";
    static final String EXTRA_EXAM_DATE = "exam_date";
    static final String EXTRA_EXAM_TIME = "exam_time";
    static final String EXTRA_EXAM_LOCATION = "exam_location";
    static final String EXTRA_TRIGGER_KIND = "trigger_kind";
    static final String EXTRA_REMINDER_DAYS = "reminder_days";

    private static final String PREFS_NAME = "lh_exam_reminders";
    private static final String KEY_SCHEDULED_CODES = "scheduled_codes";
    private static final int WIDGET_REFRESH_REQ_CODE = 900001;
    private static final int MAX_SCHEDULED_ALARMS = 60;

    private ExamReminderScheduler() {}

    public static void syncAll(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        AlarmManager alarmManager = appContext.getSystemService(AlarmManager.class);
        if (alarmManager == null) return;

        SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        Set<String> oldCodes = prefs.getStringSet(KEY_SCHEDULED_CODES, null);
        if (oldCodes != null) {
            for (String codeStr : oldCodes) {
                try {
                    int reqCode = Integer.parseInt(codeStr);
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
                } catch (NumberFormatException ignored) {}
            }
        }

        List<ExamStoreReader.ExamItem> exams = ExamStoreReader.readExams(appContext);
        LocalDateTime now = LocalDateTime.now();
        ZoneId zone = ZoneId.systemDefault();

        List<ExamStoreReader.ReminderTrigger> allTriggers = new ArrayList<>();
        for (ExamStoreReader.ExamItem exam : exams) {
            allTriggers.addAll(ExamStoreReader.computeReminderTriggers(exam, now));
        }
        allTriggers.sort(Comparator.comparing(t -> t.triggerTime));

        Set<String> newCodes = new HashSet<>();
        int count = Math.min(allTriggers.size(), MAX_SCHEDULED_ALARMS);
        for (int i = 0; i < count; i++) {
            ExamStoreReader.ReminderTrigger trigger = allTriggers.get(i);
            int reqCode = requestCodeFor(trigger.exam.id, trigger.kind);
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
            long triggerMs = trigger.triggerTime.atZone(zone).toInstant().toEpochMilli();
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerMs, pi);
            newCodes.add(Integer.toString(reqCode));
        }
        prefs.edit().putStringSet(KEY_SCHEDULED_CODES, newCodes).apply();

        scheduleWidgetRefresh(appContext, alarmManager, exams, now, zone);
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
        return bounded == WIDGET_REFRESH_REQ_CODE ? bounded + 1 : bounded;
    }
}
