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

public class ExamReminderReceiver extends BroadcastReceiver {
    public static final String CHANNEL_ID = "exam_reminders";
    private static final String CHANNEL_NAME = "考试提醒";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String action = intent.getAction();

        if (ExamReminderScheduler.ACTION_EXAM_REMINDER.equals(action)) {
            postExamNotification(context, intent);
            ExamWidgetProvider.updateAllWidgets(context);
            return;
        }

        if (ExamReminderScheduler.ACTION_WIDGET_REFRESH.equals(action)
            || Intent.ACTION_BOOT_COMPLETED.equals(action)
            || Intent.ACTION_TIME_CHANGED.equals(action)
            || Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
            ExamReminderScheduler.syncAll(context);
            ExamWidgetProvider.updateAllWidgets(context);
        }
    }

    private void postExamNotification(Context context, Intent intent) {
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

        String examId = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_ID);
        String title = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_TITLE);
        String date = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_DATE);
        String time = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_TIME);
        String location = intent.getStringExtra(ExamReminderScheduler.EXTRA_EXAM_LOCATION);
        String kind = intent.getStringExtra(ExamReminderScheduler.EXTRA_TRIGGER_KIND);
        int reminderDays = intent.getIntExtra(ExamReminderScheduler.EXTRA_REMINDER_DAYS, 0);

        if (title == null || title.trim().isEmpty()) title = "考试";

        String notifTitle = buildNotificationTitle(title, kind);
        String notifBody = buildNotificationBody(date, time, location, kind, reminderDays);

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

    static String buildNotificationTitle(String title, String kind) {
        if (ExamStoreReader.KIND_BEFORE_START.equals(kind)) {
            return "即将开考：" + title;
        }
        return "考试提醒：" + title;
    }

    static String buildNotificationBody(String date, String time, String location, String kind, int reminderDays) {
        StringBuilder sb = new StringBuilder();
        if (ExamStoreReader.KIND_BEFORE_START.equals(kind)) {
            sb.append("1 小时后开考");
        } else if (ExamStoreReader.KIND_DAY_OF.equals(kind)) {
            sb.append("今天考试");
        } else if (reminderDays == 1) {
            sb.append("明天考试");
        } else if (reminderDays > 1) {
            sb.append("还有 ").append(reminderDays).append(" 天");
        } else {
            sb.append("即将考试");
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
}
