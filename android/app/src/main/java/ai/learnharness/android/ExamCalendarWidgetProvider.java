package ai.learnharness.android;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.StyleSpan;
import android.widget.RemoteViews;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.YearMonth;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

public class ExamCalendarWidgetProvider extends AppWidgetProvider {
    private static final String ACTION_OPEN_EXAMS = "ai.learnharness.android.CAL_WIDGET_OPEN_EXAMS";
    private static final int REQ_OPEN_EXAMS = 1101;

    private static final int[] CELL_IDS = {
        R.id.cal_cell_0,  R.id.cal_cell_1,  R.id.cal_cell_2,  R.id.cal_cell_3,  R.id.cal_cell_4,  R.id.cal_cell_5,  R.id.cal_cell_6,
        R.id.cal_cell_7,  R.id.cal_cell_8,  R.id.cal_cell_9,  R.id.cal_cell_10, R.id.cal_cell_11, R.id.cal_cell_12, R.id.cal_cell_13,
        R.id.cal_cell_14, R.id.cal_cell_15, R.id.cal_cell_16, R.id.cal_cell_17, R.id.cal_cell_18, R.id.cal_cell_19, R.id.cal_cell_20,
        R.id.cal_cell_21, R.id.cal_cell_22, R.id.cal_cell_23, R.id.cal_cell_24, R.id.cal_cell_25, R.id.cal_cell_26, R.id.cal_cell_27,
        R.id.cal_cell_28, R.id.cal_cell_29, R.id.cal_cell_30, R.id.cal_cell_31, R.id.cal_cell_32, R.id.cal_cell_33, R.id.cal_cell_34,
        R.id.cal_cell_35, R.id.cal_cell_36, R.id.cal_cell_37, R.id.cal_cell_38, R.id.cal_cell_39, R.id.cal_cell_40, R.id.cal_cell_41
    };

    static final class CalendarCell {
        final LocalDate date;
        final int dayOfMonth;
        final boolean inMonth;
        final boolean isToday;
        final boolean hasExam;

        CalendarCell(LocalDate date, int dayOfMonth, boolean inMonth, boolean isToday, boolean hasExam) {
            this.date = date;
            this.dayOfMonth = dayOfMonth;
            this.inMonth = inMonth;
            this.isToday = isToday;
            this.hasExam = hasExam;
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
            RemoteViews views = buildRemoteViews(context, readResult, now);
            appWidgetManager.updateAppWidget(appWidgetId, views);
        }
        ExamReminderScheduler.syncAll(context);
    }

    public static void updateAllWidgets(Context context) {
        if (context == null) return;
        Context appContext = context.getApplicationContext();
        AppWidgetManager manager = AppWidgetManager.getInstance(appContext);
        if (manager == null) return;
        int[] ids = manager.getAppWidgetIds(new ComponentName(appContext, ExamCalendarWidgetProvider.class));
        if (ids == null || ids.length == 0) return;

        ExamStoreReader.ReadResult readResult = ExamStoreReader.readExamsDetailed(appContext);
        if (readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED) {
            // Preserve the last successfully rendered calendar widget on transient read errors.
            return;
        }
        LocalDateTime now = LocalDateTime.now();
        for (int id : ids) {
            manager.updateAppWidget(id, buildRemoteViews(appContext, readResult, now));
        }
    }

    /**
     * Builds a 42-cell (6x7) Monday-first monthly calendar grid matching
     * {@code buildMonthCalendarGrid} in {@code src/core/exams.ts}.
     */
    static List<CalendarCell> buildMonthCells(YearMonth ym, LocalDate today, Set<LocalDate> examDates) {
        if (ym == null) {
            return Collections.emptyList();
        }
        LocalDate firstOfMonth = ym.atDay(1);
        int mondayOffset = firstOfMonth.getDayOfWeek().getValue() - 1; // Mon=0 .. Sun=6
        LocalDate gridStart = firstOfMonth.minusDays(mondayOffset);

        List<CalendarCell> cells = new ArrayList<>(42);
        for (int i = 0; i < 42; i++) {
            LocalDate d = gridStart.plusDays(i);
            boolean inMonth = YearMonth.from(d).equals(ym);
            boolean isToday = today != null && d.equals(today);
            boolean hasExam = examDates != null && examDates.contains(d);
            cells.add(new CalendarCell(d, d.getDayOfMonth(), inMonth, isToday, hasExam));
        }
        return cells;
    }

    static int countExamsInMonth(List<ExamStoreReader.ExamItem> exams, YearMonth ym) {
        if (exams == null || exams.isEmpty() || ym == null) return 0;
        int count = 0;
        for (ExamStoreReader.ExamItem exam : exams) {
            if (exam == null) continue;
            LocalDate d = ExamStoreReader.parseLocalDate(exam.date);
            if (d != null && YearMonth.from(d).equals(ym)) {
                count++;
            }
        }
        return count;
    }

    static Set<LocalDate> collectExamDates(List<ExamStoreReader.ExamItem> exams) {
        if (exams == null || exams.isEmpty()) return Collections.emptySet();
        Set<LocalDate> dates = new HashSet<>();
        for (ExamStoreReader.ExamItem exam : exams) {
            if (exam == null) continue;
            LocalDate d = ExamStoreReader.parseLocalDate(exam.date);
            if (d != null) {
                dates.add(d);
            }
        }
        return dates;
    }

    static String formatMonthTitle(YearMonth ym) {
        if (ym == null) return "";
        return ym.getYear() + "年" + ym.getMonthValue() + "月";
    }

    static String formatMonthCountBadge(int count) {
        if (count <= 0) return "本月无考试";
        return "本月 " + count + " 场考试";
    }

    static String formatFooterText(ExamStoreReader.ReadResult readResult, LocalDateTime now) {
        if (readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED) {
            return "暂无法读取日程，点击打开";
        }
        ExamStoreReader.NextUpcomingExam next = ExamStoreReader.findNextUpcomingExam(readResult.exams, now);
        if (next == null || next.exam == null) {
            return "本月暂无待考 · 点击添加";
        }
        String countdown;
        if (next.inProgress) {
            countdown = "正在考试";
        } else if (next.daysLeft <= 0) {
            countdown = "今天";
        } else if (next.daysLeft == 1) {
            countdown = "明天";
        } else {
            countdown = next.daysLeft + "天后";
        }
        return "最近：" + next.exam.title + " · " + countdown;
    }

    private static RemoteViews buildRemoteViews(Context context, ExamStoreReader.ReadResult readResult, LocalDateTime now) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_exam_calendar);

        LocalDate today = now.toLocalDate();
        YearMonth currentMonth = YearMonth.from(today);

        boolean readError = readResult == null
            || readResult.status == ExamStoreReader.ReadStatus.IO_ERROR
            || readResult.status == ExamStoreReader.ReadStatus.MALFORMED;
        List<ExamStoreReader.ExamItem> exams = readError ? Collections.emptyList() : readResult.exams;

        views.setTextViewText(R.id.cal_month_title, formatMonthTitle(currentMonth));
        int monthCount = countExamsInMonth(exams, currentMonth);
        views.setTextViewText(R.id.cal_month_count, readError ? "同步中" : formatMonthCountBadge(monthCount));
        views.setColor(
            R.id.cal_month_count,
            "setTextColor",
            (!readError && monthCount > 0) ? R.color.widget_countdown_accent : R.color.widget_text_secondary
        );

        Set<LocalDate> examDates = collectExamDates(exams);
        List<CalendarCell> cells = buildMonthCells(currentMonth, today, examDates);

        for (int i = 0; i < CELL_IDS.length && i < cells.size(); i++) {
            int cellId = CELL_IDS[i];
            CalendarCell cell = cells.get(i);
            String dayLabel = String.valueOf(cell.dayOfMonth);

            if (cell.isToday && cell.hasExam) {
                views.setTextViewText(cellId, boldText(dayLabel));
                views.setInt(cellId, "setBackgroundResource", R.drawable.widget_cal_today_exam_bg);
                views.setColor(cellId, "setTextColor", R.color.widget_btn_text);
                views.setFloat(cellId, "setAlpha", 1.0f);
            } else if (cell.isToday) {
                views.setTextViewText(cellId, boldText(dayLabel));
                views.setInt(cellId, "setBackgroundResource", R.drawable.widget_cal_today_bg);
                views.setColor(cellId, "setTextColor", R.color.widget_btn_text);
                views.setFloat(cellId, "setAlpha", 1.0f);
            } else if (cell.hasExam) {
                views.setTextViewText(cellId, boldText(dayLabel));
                views.setInt(cellId, "setBackgroundResource", R.drawable.widget_cal_exam_bg);
                views.setColor(cellId, "setTextColor", R.color.widget_countdown_accent);
                views.setFloat(cellId, "setAlpha", cell.inMonth ? 1.0f : 0.55f);
            } else {
                views.setTextViewText(cellId, dayLabel);
                views.setInt(cellId, "setBackgroundResource", 0);
                views.setColor(
                    cellId,
                    "setTextColor",
                    cell.inMonth ? R.color.widget_text_primary : R.color.widget_text_secondary
                );
                views.setFloat(cellId, "setAlpha", cell.inMonth ? 1.0f : 0.45f);
            }
        }

        views.setTextViewText(R.id.cal_footer_text, formatFooterText(readResult, now));

        Intent openIntent = new Intent(context, MainActivity.class)
            .setAction(ACTION_OPEN_EXAMS)
            .putExtra(MainActivity.EXTRA_INITIAL_PATH, "/exams")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
            context,
            REQ_OPEN_EXAMS,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        views.setOnClickPendingIntent(R.id.cal_widget_root, openPi);

        return views;
    }

    private static CharSequence boldText(String text) {
        SpannableString ss = new SpannableString(text);
        ss.setSpan(new StyleSpan(Typeface.BOLD), 0, text.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return ss;
    }
}
