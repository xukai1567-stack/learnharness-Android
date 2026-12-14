package ai.learnharness.android;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.widget.RemoteViews;
import java.time.LocalDateTime;
import java.util.List;

public class ExamWidgetProvider extends AppWidgetProvider {
    private static final String ACTION_OPEN_EXAMS = "ai.learnharness.android.WIDGET_OPEN_EXAMS";
    private static final String ACTION_OPEN_REVIEW = "ai.learnharness.android.WIDGET_OPEN_REVIEW";
    private static final int REQ_OPEN_EXAMS = 1001;
    private static final int REQ_OPEN_REVIEW = 1002;

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        if (context == null || appWidgetManager == null || appWidgetIds == null || appWidgetIds.length == 0) {
            return;
        }
        List<ExamStoreReader.ExamItem> exams = ExamStoreReader.readExams(context);
        ExamStoreReader.NextUpcomingExam next = ExamStoreReader.findNextUpcomingExam(exams, LocalDateTime.now());
        for (int appWidgetId : appWidgetIds) {
            RemoteViews views = buildRemoteViews(context, next);
            appWidgetManager.updateAppWidget(appWidgetId, views);
        }
        ExamReminderScheduler.syncAll(context);
    }

    public static void updateAllWidgets(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        AppWidgetManager manager = AppWidgetManager.getInstance(appContext);
        if (manager == null) return;
        int[] ids = manager.getAppWidgetIds(new ComponentName(appContext, ExamWidgetProvider.class));
        if (ids == null || ids.length == 0) return;

        List<ExamStoreReader.ExamItem> exams = ExamStoreReader.readExams(appContext);
        ExamStoreReader.NextUpcomingExam next = ExamStoreReader.findNextUpcomingExam(exams, LocalDateTime.now());
        for (int id : ids) {
            manager.updateAppWidget(id, buildRemoteViews(appContext, next));
        }
    }

    private static RemoteViews buildRemoteViews(Context context, ExamStoreReader.NextUpcomingExam next) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_next_exam);

        if (next == null || next.exam == null) {
            views.setTextViewText(R.id.widget_title, "暂无待考，点此添加");
            views.setTextViewText(R.id.widget_countdown, "");
            views.setTextViewText(R.id.widget_details, "点击打开考试日程");
        } else {
            views.setTextViewText(R.id.widget_title, next.exam.title);
            views.setTextViewText(R.id.widget_countdown, formatCountdownBadge(next));
            views.setTextColor(
                R.id.widget_countdown,
                next.inProgress ? Color.parseColor("#34D399") : Color.parseColor("#60A5FA")
            );
            views.setTextViewText(R.id.widget_details, formatExamDetails(next.exam));
        }

        Intent bodyIntent = new Intent(context, MainActivity.class)
            .setAction(ACTION_OPEN_EXAMS)
            .putExtra(MainActivity.EXTRA_INITIAL_PATH, "/exams")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent bodyPi = PendingIntent.getActivity(
            context,
            REQ_OPEN_EXAMS,
            bodyIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        views.setOnClickPendingIntent(R.id.widget_root, bodyPi);

        Intent reviewIntent = new Intent(context, MainActivity.class)
            .setAction(ACTION_OPEN_REVIEW)
            .putExtra(MainActivity.EXTRA_INITIAL_PATH, buildReviewPath(next))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent reviewPi = PendingIntent.getActivity(
            context,
            REQ_OPEN_REVIEW,
            reviewIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        views.setOnClickPendingIntent(R.id.widget_review_btn, reviewPi);

        return views;
    }

    static String formatCountdownBadge(ExamStoreReader.NextUpcomingExam next) {
        if (next == null) return "";
        if (next.inProgress) return "进行中";
        if (next.daysLeft <= 0) return "今天";
        if (next.daysLeft == 1) return "明天";
        return "还有 " + next.daysLeft + " 天";
    }

    static String formatExamDetails(ExamStoreReader.ExamItem exam) {
        if (exam == null) return "";
        StringBuilder line1 = new StringBuilder();
        if (exam.date != null && !exam.date.isEmpty()) {
            line1.append(exam.date);
        }
        if (exam.time != null && !exam.time.isEmpty()) {
            if (line1.length() > 0) line1.append(" ");
            line1.append(exam.time);
        }
        if (exam.location != null && !exam.location.isEmpty()) {
            if (line1.length() > 0) line1.append("\n");
            line1.append(exam.location);
        }
        return line1.toString();
    }

    static String buildReviewPath(ExamStoreReader.NextUpcomingExam next) {
        if (next != null && next.exam != null && next.exam.id != null && !next.exam.id.isEmpty()) {
            return "/exams?review=" + next.exam.id;
        }
        return "/exams?review=next";
    }
}
