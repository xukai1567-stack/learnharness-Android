package ai.learnharness.android;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class ExamWidgetProvider extends AppWidgetProvider {
    private static final String ACTION_OPEN_EXAMS = "ai.learnharness.android.WIDGET_OPEN_EXAMS";
    private static final String ACTION_OPEN_REVIEW = "ai.learnharness.android.WIDGET_OPEN_REVIEW";
    private static final int REQ_OPEN_EXAMS = 1001;
    private static final int REQ_OPEN_REVIEW = 1002;
    private static final int DEFAULT_SECONDARY_CAPACITY = 2;
    private static final int MAX_SECONDARY_ROWS = 4;

    private static final int[] ROW_IDS = {
        R.id.widget_row_1,
        R.id.widget_row_2,
        R.id.widget_row_3,
        R.id.widget_row_4
    };
    private static final int[] ROW_TITLE_IDS = {
        R.id.widget_row_1_title,
        R.id.widget_row_2_title,
        R.id.widget_row_3_title,
        R.id.widget_row_4_title
    };
    private static final int[] ROW_META_IDS = {
        R.id.widget_row_1_meta,
        R.id.widget_row_2_meta,
        R.id.widget_row_3_meta,
        R.id.widget_row_4_meta
    };
    private static final int[] ROW_DAYS_IDS = {
        R.id.widget_row_1_days,
        R.id.widget_row_2_days,
        R.id.widget_row_3_days,
        R.id.widget_row_4_days
    };

    static final class SecondaryRow {
        final String title;
        final String meta;
        final String countdown;
        final boolean inProgress;

        SecondaryRow(String title, String meta, String countdown, boolean inProgress) {
            this.title = title;
            this.meta = meta;
            this.countdown = countdown;
            this.inProgress = inProgress;
        }
    }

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
        final List<SecondaryRow> secondaryRows;

        WidgetState(
            Kind kind,
            String header,
            String title,
            String countdown,
            String countdownNum,
            String countdownUnit,
            String details,
            boolean inProgress,
            String reviewPath,
            List<SecondaryRow> secondaryRows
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
            this.secondaryRows = secondaryRows == null
                ? Collections.emptyList()
                : Collections.unmodifiableList(secondaryRows);
        }
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        if (context == null || appWidgetManager == null || appWidgetIds == null || appWidgetIds.length == 0) {
            return;
        }
        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(context);
        LocalDateTime now = LocalDateTime.now();
        for (int appWidgetId : appWidgetIds) {
            int maxSecondary = secondaryRowCapacityForOptions(appWidgetManager.getAppWidgetOptions(appWidgetId));
            WidgetState state = resolveWidgetState(readResult, now, maxSecondary);
            RemoteViews views = buildRemoteViews(context, state);
            appWidgetManager.updateAppWidget(appWidgetId, views);
        }
        ExamReminderScheduler.syncAll(context);
    }

    @Override
    public void onAppWidgetOptionsChanged(
        Context context,
        AppWidgetManager appWidgetManager,
        int appWidgetId,
        Bundle newOptions
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions);
        if (context == null || appWidgetManager == null) {
            return;
        }
        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(context);
        int maxSecondary = secondaryRowCapacityForOptions(newOptions);
        WidgetState state = resolveWidgetState(readResult, LocalDateTime.now(), maxSecondary);
        if (state.kind == WidgetState.Kind.ERROR) {
            return;
        }
        appWidgetManager.updateAppWidget(appWidgetId, buildRemoteViews(context, state));
    }

    public static void updateAllWidgets(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        AppWidgetManager manager = AppWidgetManager.getInstance(appContext);
        if (manager == null) return;
        int[] ids = manager.getAppWidgetIds(new ComponentName(appContext, ExamWidgetProvider.class));
        if (ids == null || ids.length == 0) return;

        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(appContext);
        if (readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED) {
            // Preserve the last successfully rendered widget instead of overwriting with an empty/error state.
            return;
        }
        LocalDateTime now = LocalDateTime.now();
        for (int id : ids) {
            int maxSecondary = secondaryRowCapacityForOptions(manager.getAppWidgetOptions(id));
            WidgetState state = resolveWidgetState(readResult, now, maxSecondary);
            manager.updateAppWidget(id, buildRemoteViews(appContext, state));
        }
    }

    public static int secondaryRowCapacityForHeightDp(int minHeightDp) {
        if (minHeightDp >= 250) return 4;
        if (minHeightDp >= 160) return 2;
        return 0;
    }

    private static int secondaryRowCapacityForOptions(Bundle options) {
        if (options == null) return DEFAULT_SECONDARY_CAPACITY;
        int minHeightDp = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0);
        if (minHeightDp <= 0) return DEFAULT_SECONDARY_CAPACITY;
        return secondaryRowCapacityForHeightDp(minHeightDp);
    }

    static WidgetState resolveWidgetState(ExamStoreReader.ReadResult readResult, LocalDateTime now) {
        return resolveWidgetState(readResult, now, DEFAULT_SECONDARY_CAPACITY);
    }

    static WidgetState resolveWidgetState(
        ExamStoreReader.ReadResult readResult,
        LocalDateTime now,
        int maxSecondary
    ) {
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
                "/exams?review=next",
                Collections.emptyList()
            );
        }
        int clampedSecondary = Math.max(0, Math.min(MAX_SECONDARY_ROWS, maxSecondary));
        List<ExamStoreReader.NextUpcomingExam> upcoming =
            ExamStoreReader.listUpcomingExams(readResult.exams, now, 1 + clampedSecondary);
        if (upcoming.isEmpty() || upcoming.get(0) == null || upcoming.get(0).exam == null) {
            return new WidgetState(
                WidgetState.Kind.EMPTY,
                "下一场考试",
                "暂无待考，点此添加",
                "",
                formatCountdownNumber(null),
                formatCountdownUnit(null),
                "点击打开考试日程",
                false,
                "/exams?review=next",
                Collections.emptyList()
            );
        }
        ExamStoreReader.NextUpcomingExam hero = upcoming.get(0);
        List<SecondaryRow> rows = new ArrayList<>();
        for (int i = 1; i < upcoming.size(); i++) {
            ExamStoreReader.NextUpcomingExam item = upcoming.get(i);
            if (item == null || item.exam == null) continue;
            rows.add(new SecondaryRow(
                item.exam.title,
                formatSecondaryMeta(item.exam),
                formatSecondaryCountdown(item),
                item.inProgress
            ));
        }
        return new WidgetState(
            WidgetState.Kind.UPCOMING,
            hero.inProgress ? "正在考试" : "下一场考试",
            hero.exam.title,
            formatCountdownBadge(hero),
            formatCountdownNumber(hero),
            formatCountdownUnit(hero),
            formatExamDetails(hero.exam),
            hero.inProgress,
            buildReviewPath(hero),
            rows
        );
    }

    private static RemoteViews buildRemoteViews(Context context, WidgetState state) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_next_exam);

        views.setTextViewText(R.id.widget_header, state.header);
        views.setTextViewText(R.id.widget_title, state.title);
        views.setTextViewText(R.id.widget_countdown_num, state.countdownNum);
        views.setTextViewText(R.id.widget_countdown_unit, state.countdownUnit);
        views.setTextViewText(R.id.widget_details, state.details);

        float numSizeSp = 26f;
        if (state.countdownNum != null) {
            if (state.countdownNum.length() >= 4) {
                numSizeSp = 18f;
            } else if (state.countdownNum.length() == 3) {
                numSizeSp = 20f;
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

        List<SecondaryRow> rows = state.secondaryRows;
        boolean hasSecondary = rows != null && !rows.isEmpty();
        views.setViewVisibility(R.id.widget_upcoming_divider, hasSecondary ? View.VISIBLE : View.GONE);

        for (int i = 0; i < ROW_IDS.length; i++) {
            if (hasSecondary && i < rows.size()) {
                SecondaryRow row = rows.get(i);
                views.setViewVisibility(ROW_IDS[i], View.VISIBLE);
                views.setTextViewText(ROW_TITLE_IDS[i], row.title);
                views.setTextViewText(ROW_META_IDS[i], row.meta);
                views.setTextViewText(ROW_DAYS_IDS[i], row.countdown);
                views.setColor(
                    ROW_DAYS_IDS[i],
                    "setTextColor",
                    row.inProgress ? R.color.widget_countdown_live : R.color.widget_countdown_accent
                );
                views.setOnClickPendingIntent(ROW_IDS[i], bodyPi);
            } else {
                views.setViewVisibility(ROW_IDS[i], View.GONE);
            }
        }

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

    static String formatSecondaryCountdown(ExamStoreReader.NextUpcomingExam next) {
        if (next == null) return "";
        if (next.inProgress) return "进行中";
        if (next.daysLeft <= 0) return "今天";
        if (next.daysLeft == 1) return "明天";
        return next.daysLeft + "天后";
    }

    static String formatSecondaryMeta(ExamStoreReader.ExamItem exam) {
        if (exam == null) return "";
        StringBuilder sb = new StringBuilder();
        if (exam.date != null && !exam.date.isEmpty()) {
            String d = exam.date.trim();
            if (d.length() == 10 && d.charAt(4) == '-') {
                sb.append(d.substring(5));
            } else {
                sb.append(d);
            }
        }
        if (exam.time != null && !exam.time.isEmpty()) {
            String t = exam.time.trim();
            int dash = t.indexOf('-');
            String start = dash > 0 ? t.substring(0, dash) : t;
            if (!start.isEmpty()) {
                if (sb.length() > 0) sb.append(' ');
                sb.append(start);
            }
        }
        return sb.toString();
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
