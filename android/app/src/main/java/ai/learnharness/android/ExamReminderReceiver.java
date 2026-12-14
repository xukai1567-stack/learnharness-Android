package ai.learnharness.android;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.temporal.ChronoUnit;
import java.util.Locale;

public class ExamReminderReceiver extends BroadcastReceiver {
    public static final String CHANNEL_ID = "exam_reminders";
    private static final String CHANNEL_NAME = "考试提醒";

    static final class DeliveryDecision {
        final boolean shouldDeliver;
        final boolean shouldResync;
        final String title;
        final String date;
        final String time;
        final String location;
        final int reminderDays;

        DeliveryDecision(
            boolean shouldDeliver,
            boolean shouldResync,
            String title,
            String date,
            String time,
            String location,
            int reminderDays
        ) {
            this.shouldDeliver = shouldDeliver;
            this.shouldResync = shouldResync;
            this.title = title;
            this.date = date;
            this.time = time;
            this.location = location;
            this.reminderDays = reminderDays;
        }

        static DeliveryDecision skip(boolean shouldResync) {
            return new DeliveryDecision(false, shouldResync, "", "", "", "", 0);
        }

        static DeliveryDecision deliver(String title, String date, String time, String location, int reminderDays) {
            return new DeliveryDecision(true, false, title, date, time, location, reminderDays);
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String action = intent.getAction();

        if (ExamReminderScheduler.ACTION_EXAM_REMINDER.equals(action)) {
            postExamNotification(context, intent);
            ExamWidgetProvider.updateAllWidgets(context);
            ExamCalendarWidgetProvider.updateAllWidgets(context);
            return;
        }

        if (ExamReminderScheduler.ACTION_WIDGET_REFRESH.equals(action)
            || ExamReminderScheduler.ACTION_EXAM_SYNC_RETRY.equals(action)) {
            ExamReminderScheduler.syncAll(context, false);
            ExamWidgetProvider.updateAllWidgets(context);
            ExamCalendarWidgetProvider.updateAllWidgets(context);
            return;
        }

        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
            || Intent.ACTION_TIME_CHANGED.equals(action)
            || Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
            ExamReminderScheduler.syncAll(context, true);
            ExamWidgetProvider.updateAllWidgets(context);
            ExamCalendarWidgetProvider.updateAllWidgets(context);
        }
    }

    private void postExamNotification(Context context, Intent intent) {
        String examId = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_ID);
        String scheduledTitle = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_TITLE);
        String scheduledDate = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_DATE);
        String scheduledTime = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_TIME);
        String scheduledLocation = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_LOCATION);
        String kind = intent.getStringExtra(ExamReminderScheduler.EXTRA_TRIGGER_KIND);
        int scheduledReminderDays = intent.getIntExtra(ExamReminderScheduler.EXTRA_REMINDER_DAYS, 0);

        LocalDateTime now = LocalDateTime.now();
        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(context);
        DeliveryDecision decision = evaluateReminderDelivery(
            readResult,
            examId,
            scheduledDate,
            scheduledTime,
            scheduledTitle,
            scheduledLocation,
            scheduledReminderDays,
            now
        );

        if (!decision.shouldDeliver) {
            if (decision.shouldResync) {
                ExamReminderScheduler.syncAll(context, false);
            }
            return;
        }

        if (Build.VERSION.SDK_INT >= 33
            && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;

        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("即将到来的考试倒计时与开考前提醒");
        manager.createNotificationChannel(channel);

        String title = (decision.title == null || decision.title.trim().isEmpty()) ? "考试" : decision.title;
        String notifTitle = buildNotificationTitle(title, kind);
        String notifBody = buildNotificationBody(
            decision.date,
            decision.time,
            decision.location,
            kind,
            decision.reminderDays,
            now
        );

        Intent openIntent = new Intent(context, MainActivity.class)
            .setAction("ai.learnharness.android.OPEN_EXAMS_FROM_NOTIF")
            .putExtra(MainActivity.EXTRA_INITIAL_PATH, "/exams")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);

        int notifId = notificationIdFor(examId, kind);
        PendingIntent tapPi = PendingIntent.getActivity(
            context,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification notification = new Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_learnharness)
            .setContentTitle(notifTitle)
            .setContentText(notifBody)
            .setStyle(new Notification.BigTextStyle().bigText(notifBody))
            .setContentIntent(tapPi)
            .setAutoCancel(true)
            .build();

        manager.notify(notifId, notification);
    }

    static DeliveryDecision evaluateReminderDelivery(
        ExamStoreReader.ReadResult readResult,
        String examId,
        String scheduledDate,
        String scheduledTime,
        String scheduledTitle,
        String scheduledLocation,
        int scheduledReminderDays,
        LocalDateTime now
    ) {
        if (readResult != null
            && (readResult.status == ExamStoreReader.ReadStatus.OK
                || readResult.status == ExamStoreReader.ReadStatus.NOT_FOUND)) {
            ExamStoreReader.ExamItem liveExam = null;
            if (examId != null && !examId.isEmpty()) {
                for (ExamStoreReader.ExamItem item : readResult.exams) {
                    if (examId.equals(item.id)) {
                        liveExam = item;
                        break;
                    }
                }
            }
            if (liveExam == null) {
                return DeliveryDecision.skip(true);
            }
            if (!norm(liveExam.date).equals(norm(scheduledDate))
                || !norm(liveExam.time).equals(norm(scheduledTime))) {
                return DeliveryDecision.skip(true);
            }
            if (liveExam.reminderDays < 0) {
                return DeliveryDecision.skip(true);
            }
            if (ExamStoreReader.isExamEnded(liveExam, now)) {
                return DeliveryDecision.skip(true);
            }
            return DeliveryDecision.deliver(
                liveExam.title,
                liveExam.date,
                liveExam.time,
                liveExam.location,
                liveExam.reminderDays
            );
        }

        // Transient IO_ERROR or MALFORMED: still suppress if the scheduled exam has already ended.
        ExamStoreReader.ExamItem fallback = new ExamStoreReader.ExamItem(
            norm(examId),
            norm(scheduledTitle),
            norm(scheduledDate),
            norm(scheduledTime),
            null,
            null,
            norm(scheduledLocation),
            "",
            scheduledReminderDays
        );
        if (ExamStoreReader.isExamEnded(fallback, now)) {
            return DeliveryDecision.skip(false);
        }
        return DeliveryDecision.deliver(
            scheduledTitle,
            scheduledDate,
            scheduledTime,
            scheduledLocation,
            scheduledReminderDays
        );
    }

    static String buildNotificationTitle(String title, String kind) {
        if (ExamStoreReader.KIND_BEFORE_START.equals(kind)) {
            return "即将开考：" + title;
        }
        return "考试提醒：" + title;
    }

    static String buildNotificationBody(String date, String time, String location, String kind, int reminderDays) {
        return buildNotificationBody(date, time, location, kind, reminderDays, null);
    }

    static String buildNotificationBody(
        String date,
        String time,
        String location,
        String kind,
        int reminderDays,
        LocalDateTime now
    ) {
        StringBuilder sb = new StringBuilder();
        LocalDate examDate = ExamStoreReader.parseLocalDate(date);
        LocalTime start = ExamStoreReader.parseTimeRange(time)[0];

        if (ExamStoreReader.KIND_BEFORE_START.equals(kind)) {
            if (start != null) {
                String startStr = String.format(Locale.US, "%02d:%02d", start.getHour(), start.getMinute());
                if (examDate != null && now != null) {
                    LocalDateTime startDt = examDate.atTime(start);
                    long minutesUntilStart = ChronoUnit.MINUTES.between(now, startDt);
                    if (minutesUntilStart <= 0) {
                        sb.append("考试已于 ").append(startStr).append(" 开始");
                    } else if (minutesUntilStart < 50) {
                        sb.append("即将开考（").append(startStr).append(" 开始）");
                    } else if (minutesUntilStart <= 70) {
                        sb.append("1 小时后开考（").append(startStr).append("）");
                    } else if (examDate.equals(now.toLocalDate())) {
                        sb.append("今日 ").append(startStr).append(" 开考");
                    } else {
                        sb.append("即将开考（").append(startStr).append(" 开始）");
                    }
                } else {
                    sb.append("即将开考（").append(startStr).append(" 开始）");
                }
            } else {
                sb.append("即将开考");
            }
        } else if (ExamStoreReader.KIND_DAY_OF.equals(kind)) {
            sb.append("今天考试");
        } else {
            long effectiveDays = reminderDays;
            if (examDate != null && now != null) {
                effectiveDays = ChronoUnit.DAYS.between(now.toLocalDate(), examDate);
            }
            if (effectiveDays <= 0 && examDate != null && now != null) {
                sb.append("今天考试");
            } else if (effectiveDays == 1) {
                sb.append("明天考试");
            } else if (effectiveDays > 1) {
                sb.append("还有 ").append(effectiveDays).append(" 天");
            } else {
                sb.append("即将考试");
            }
        }
        if (date != null && !date.isEmpty()) {
            sb.append(" · ").append(date);
        }
        if (time != null && !time.isEmpty()) {
            sb.append(" ").append(time);
        }
        if (location != null && !location.isEmpty()) {
            sb.append(" · ").append(location);
        }
        return sb.toString();
    }

    static int notificationIdFor(String examId, String kind) {
        int hash = ((examId == null ? "" : examId) + ":" + (kind == null ? "" : kind)).hashCode();
        return 2000 + ((hash & 0x7fffffff) % 50000);
    }

    private static String norm(String s) {
        return s == null ? "" : s.trim();
    }
}
