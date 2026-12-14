package ai.learnharness.android;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.util.TypedValue;
import android.widget.RemoteViews;
import java.time.LocalDateTime;

public class ExamWidgetProvider extends AppWidgetProvider {
    private static final String ACTION_OPEN_EXAMS = "ai.learnharness.android.WIDGET_OPEN_EXAMS";
    private static final String ACTION_OPEN_REVIEW = "ai.learnharness.android.WIDGET_OPEN_REVIEW";
    private static final int REQ_OPEN_EXAMS = 1001;
    private static final int REQ_OPEN_REVIEW = 1002;

    static final class WidgetState {
        enum Kind {
            UPCOMING,
            EMPTY,
            ERROR
        }

        final Kind kind;
        final String header;
        final String title;
        final String countdown;
        final String countdownNum;
        final String countdownUnit;
        final String details;
        final boolean inProgress;
        final String reviewPath;

        WidgetState(
            Kind kind,
            String header,
            String title,
            String countdown,
            String countdownNum,
            String countdownUnit,
            String details,
            boolean inProgress,
            String reviewPath
        ) {
            this.kind = kind;
            this.header = header;
            this.title = title;
            this.countdown = countdown;
            this.countdownNum = countdownNum;
            this.countdownUnit = countdownUnit;
            this.details = details;
            this.inProgress = inProgress;
            this.reviewPath = reviewPath;
        }
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        if (context == null || appWidgetManager == null || appWidgetIds == null || appWidgetIds.length == 0) {
            return;
        }
        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(context);
        WidgetState state = resolveWidgetState(readResult, LocalDateTime.now());
        for (int appWidgetId : appWidgetIds) {
            RemoteViews views = buildRemoteViews(context, state);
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

        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(appContext);
        WidgetState state = resolveWidgetState(readResult, LocalDateTime.now());
        if (state.kind == WidgetState.Kind.ERROR) {
            // Preserve the last successfully rendered widget instead of overwriting with an empty/error state.
            return;
        }
        for (int id : ids) {
            manager.updateAppWidget(id, buildRemoteViews(appContext, state));
        }
    }

    static WidgetState resolveWidgetState(ExamStoreReader.ReadResult readResult, LocalDateTime now) {
        if (readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED) {
            return new WidgetState(
                WidgetState.Kind.ERROR,
                "下一场考试",
                "考试日程同步中",
                "",
                "—",
                "同步中",
                "暂无法读取日程，点击打开或稍后重试",
                false,
                "/exams?review=next"
            );
        }
        ExamStoreReader.NextUpcomingExam next = ExamStoreReader.findNextUpcomingExam(readResult.exams, now);
        if (next == null || next.exam == null) {
            return new WidgetState(
                WidgetState.Kind.EMPTY,
                "下一场考试",
                "暂无待考，点此添加",
                "",
                formatCountdownNumber(null),
                formatCountdownUnit(null),
                "点击打开考试日程",
                false,
                "/exams?review=next"
            );
        }
        return new WidgetState(
            WidgetState.Kind.UPCOMING,
            next.inProgress ? "正在考试" : "下一场考试",
            next.exam.title,
            formatCountdownBadge(next),
            formatCountdownNumber(next),
            formatCountdownUnit(next),
            formatExamDetails(next.exam),
            next.inProgress,
            buildReviewPath(next)
        );
    }

    private static RemoteViews buildRemoteViews(Context context, WidgetState state) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_next_exam);

        views.setTextViewText(R.id.widget_header, state.header);
        views.setTextViewText(R.id.widget_title, state.title);
        views.setTextViewText(R.id.widget_countdown_num, state.countdownNum);
        views.setTextViewText(R.id.widget_countdown_unit, state.countdownUnit);
        views.setTextViewText(R.id.widget_details, state.details);

        float numSizeSp = 28f;
        if (state.countdownNum != null) {
            if (state.countdownNum.length() >= 4) {
                numSizeSp = 20f;
            } else if (state.countdownNum.length() == 3) {
                numSizeSp = 22f;
            }
        }
        views.setTextViewTextSize(R.id.widget_countdown_num, TypedValue.COMPLEX_UNIT_SP, numSizeSp);

        int countdownColorRes;
        if (state.kind == WidgetState.Kind.UPCOMING) {
            countdownColorRes = state.inProgress
                ? R.color.widget_countdown_live
                : R.color.widget_countdown_accent;
        } else {
            countdownColorRes = R.color.widget_text_secondary;
        }
        views.setColor(R.id.widget_countdown_num, "setTextColor", countdownColorRes);
        views.setColor(R.id.widget_countdown_unit, "setTextColor", countdownColorRes);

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
            .putExtra(MainActivity.EXTRA_INITIAL_PATH, state.reviewPath)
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

    static String formatCountdownNumber(ExamStoreReader.NextUpcomingExam next) {
        if (next == null) return "—";
        if (next.inProgress) return "LIVE";
        if (next.daysLeft <= 0) return "今";
        return String.valueOf(next.daysLeft);
    }

    static String formatCountdownUnit(ExamStoreReader.NextUpcomingExam next) {
        if (next == null) return "无待考";
        if (next.inProgress) return "进行中";
        if (next.daysLeft <= 0) return "今天";
        return "天后";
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
