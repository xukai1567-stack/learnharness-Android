package ai.learnharness.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.time.DayOfWeek;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.YearMonth;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;

public class ExamCalendarWidgetTest {

    private static ExamStoreReader.ExamItem exam(String id, String title, String date, String time) {
        return new ExamStoreReader.ExamItem(id, title, date, time, null, null, "", "", 3);
    }

    @Test
    public void buildMonthCells_december2026_mondayFirst42Cells() {
        // 2026-12-01 is a Tuesday -> mondayOffset = 1, so index 0 is 2026-11-30 (Mon)
        YearMonth ym = YearMonth.of(2026, 12);
        LocalDate today = LocalDate.of(2026, 12, 14);
        Set<LocalDate> examDates = new HashSet<>(Arrays.asList(
            LocalDate.of(2026, 12, 14),
            LocalDate.of(2026, 12, 17),
            LocalDate.of(2027, 1, 2)
        ));

        List<ExamCalendarWidgetProvider.CalendarCell> cells =
            ExamCalendarWidgetProvider.buildMonthCells(ym, today, examDates);

        assertEquals(42, cells.size());
        assertEquals(DayOfWeek.MONDAY, cells.get(0).date.getDayOfWeek());
        assertEquals(DayOfWeek.SUNDAY, cells.get(6).date.getDayOfWeek());

        // Index 0: 2026-11-30 (adjacent previous month)
        assertEquals(LocalDate.of(2026, 11, 30), cells.get(0).date);
        assertEquals(30, cells.get(0).dayOfMonth);
        assertFalse(cells.get(0).inMonth);
        assertFalse(cells.get(0).isToday);
        assertFalse(cells.get(0).hasExam);

        // Index 1: 2026-12-01 (first day of month)
        assertEquals(LocalDate.of(2026, 12, 1), cells.get(1).date);
        assertEquals(1, cells.get(1).dayOfMonth);
        assertTrue(cells.get(1).inMonth);

        // Index 14: 2026-12-14 (today + exam)
        ExamCalendarWidgetProvider.CalendarCell todayCell = cells.get(14);
        assertEquals(today, todayCell.date);
        assertTrue(todayCell.inMonth);
        assertTrue(todayCell.isToday);
        assertTrue(todayCell.hasExam);

        // Index 17: 2026-12-17 (exam only)
        ExamCalendarWidgetProvider.CalendarCell examCell = cells.get(17);
        assertEquals(LocalDate.of(2026, 12, 17), examCell.date);
        assertTrue(examCell.inMonth);
        assertFalse(examCell.isToday);
        assertTrue(examCell.hasExam);

        // Index 31: 2026-12-31 (last day of month)
        assertEquals(LocalDate.of(2026, 12, 31), cells.get(31).date);
        assertTrue(cells.get(31).inMonth);

        // Index 32: 2027-01-01 (trailing next year/month)
        assertEquals(LocalDate.of(2027, 1, 1), cells.get(32).date);
        assertFalse(cells.get(32).inMonth);

        // Index 33: 2027-01-02 (trailing next month exam)
        assertEquals(LocalDate.of(2027, 1, 2), cells.get(33).date);
        assertFalse(cells.get(33).inMonth);
        assertTrue(cells.get(33).hasExam);

        // Index 41: 2027-01-10
        assertEquals(LocalDate.of(2027, 1, 10), cells.get(41).date);

        // Every cell is strictly consecutive (+1 day)
        for (int i = 1; i < cells.size(); i++) {
            assertEquals(cells.get(i - 1).date.plusDays(1), cells.get(i).date);
        }
    }

    @Test
    public void buildMonthCells_monthStartingOnMondayAndSunday() {
        // 2026-06-01 is a Monday -> mondayOffset = 0
        List<ExamCalendarWidgetProvider.CalendarCell> june =
            ExamCalendarWidgetProvider.buildMonthCells(YearMonth.of(2026, 6), null, null);
        assertEquals(42, june.size());
        assertEquals(LocalDate.of(2026, 6, 1), june.get(0).date);
        assertTrue(june.get(0).inMonth);
        assertEquals(LocalDate.of(2026, 6, 30), june.get(29).date);
        assertTrue(june.get(29).inMonth);
        assertEquals(LocalDate.of(2026, 7, 1), june.get(30).date);
        assertFalse(june.get(30).inMonth);

        // 2026-11-01 is a Sunday -> mondayOffset = 6
        List<ExamCalendarWidgetProvider.CalendarCell> nov =
            ExamCalendarWidgetProvider.buildMonthCells(YearMonth.of(2026, 11), null, null);
        assertEquals(42, nov.size());
        assertEquals(LocalDate.of(2026, 10, 26), nov.get(0).date);
        assertFalse(nov.get(0).inMonth);
        assertEquals(LocalDate.of(2026, 11, 1), nov.get(6).date);
        assertTrue(nov.get(6).inMonth);
        assertEquals(LocalDate.of(2026, 11, 30), nov.get(35).date);
        assertTrue(nov.get(35).inMonth);
        assertEquals(LocalDate.of(2026, 12, 1), nov.get(36).date);
        assertFalse(nov.get(36).inMonth);
    }

    @Test
    public void buildMonthCells_leapYearAndNonLeapYearFebruary_andYearBoundary() {
        // 2024-02 is a leap year (29 days); 2024-02-01 is Thursday -> mondayOffset = 3
        List<ExamCalendarWidgetProvider.CalendarCell> leapFeb =
            ExamCalendarWidgetProvider.buildMonthCells(
                YearMonth.of(2024, 2),
                LocalDate.of(2024, 2, 29),
                Collections.singleton(LocalDate.of(2024, 2, 29))
            );
        assertEquals(42, leapFeb.size());
        assertEquals(LocalDate.of(2024, 1, 29), leapFeb.get(0).date);
        assertEquals(LocalDate.of(2024, 2, 1), leapFeb.get(3).date);
        // 3 + 28 = 31 -> 2024-02-29
        assertEquals(LocalDate.of(2024, 2, 29), leapFeb.get(31).date);
        assertTrue(leapFeb.get(31).inMonth);
        assertTrue(leapFeb.get(31).isToday);
        assertTrue(leapFeb.get(31).hasExam);
        assertEquals(LocalDate.of(2024, 3, 1), leapFeb.get(32).date);
        assertFalse(leapFeb.get(32).inMonth);

        // 2026-02 is a non-leap year (28 days); 2026-02-01 is Sunday -> mondayOffset = 6
        List<ExamCalendarWidgetProvider.CalendarCell> nonLeapFeb =
            ExamCalendarWidgetProvider.buildMonthCells(YearMonth.of(2026, 2), null, null);
        assertEquals(LocalDate.of(2026, 2, 28), nonLeapFeb.get(33).date);
        assertTrue(nonLeapFeb.get(33).inMonth);
        assertEquals(LocalDate.of(2026, 3, 1), nonLeapFeb.get(34).date);
        assertFalse(nonLeapFeb.get(34).inMonth);

        // Year boundary: 2026-01-01 is Thursday -> leading days from Dec 2025
        List<ExamCalendarWidgetProvider.CalendarCell> jan2026 =
            ExamCalendarWidgetProvider.buildMonthCells(YearMonth.of(2026, 1), null, null);
        assertEquals(LocalDate.of(2025, 12, 29), jan2026.get(0).date);
        assertFalse(jan2026.get(0).inMonth);
        assertEquals(LocalDate.of(2026, 1, 1), jan2026.get(3).date);
        assertTrue(jan2026.get(3).inMonth);
    }

    @Test
    public void countExamsInMonth_countsOnlyTargetYearMonth() {
        List<ExamStoreReader.ExamItem> exams = Arrays.asList(
            exam("e1", "细胞生物学", "2026-12-14", "09:00-11:00"),
            exam("e2", "分子生物学", "2026-12-14", "14:00-16:00"),
            exam("e3", "生理学", "2026-12-28", "09:00"),
            exam("e4", "上月考试", "2026-11-30", ""),
            exam("e5", "明年同月", "2027-12-14", ""),
            exam("e6", "无效日期", "not-a-date", "")
        );

        assertEquals(3, ExamCalendarWidgetProvider.countExamsInMonth(exams, YearMonth.of(2026, 12)));
        assertEquals(1, ExamCalendarWidgetProvider.countExamsInMonth(exams, YearMonth.of(2026, 11)));
        assertEquals(1, ExamCalendarWidgetProvider.countExamsInMonth(exams, YearMonth.of(2027, 12)));
        assertEquals(0, ExamCalendarWidgetProvider.countExamsInMonth(exams, YearMonth.of(2026, 10)));
        assertEquals(0, ExamCalendarWidgetProvider.countExamsInMonth(Collections.emptyList(), YearMonth.of(2026, 12)));
        assertEquals(0, ExamCalendarWidgetProvider.countExamsInMonth(null, YearMonth.of(2026, 12)));
    }

    @Test
    public void formatHelpers_produceExpectedLabels() {
        assertEquals("2026年12月", ExamCalendarWidgetProvider.formatMonthTitle(YearMonth.of(2026, 12)));
        assertEquals("本月 3 场考试", ExamCalendarWidgetProvider.formatMonthCountBadge(3));
        assertEquals("本月无考试", ExamCalendarWidgetProvider.formatMonthCountBadge(0));

        LocalDateTime now = LocalDateTime.of(2026, 12, 14, 10, 0);

        ExamStoreReader.ReadResult upcoming = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK,
            Collections.singletonList(exam("e1", "细胞生物学", "2026-12-17", "09:00-11:00")),
            null
        );
        assertEquals("最近：细胞生物学 · 3天后", ExamCalendarWidgetProvider.formatFooterText(upcoming, now));

        ExamStoreReader.ReadResult live = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK,
            Collections.singletonList(exam("e2", "生物化学", "2026-12-14", "09:00-11:00")),
            null
        );
        assertEquals("最近：生物化学 · 正在考试", ExamCalendarWidgetProvider.formatFooterText(live, now));

        ExamStoreReader.ReadResult empty = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.NOT_FOUND,
            Collections.emptyList(),
            null
        );
        assertEquals("本月暂无待考 · 点击添加", ExamCalendarWidgetProvider.formatFooterText(empty, now));

        ExamStoreReader.ReadResult ioError = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.IO_ERROR,
            Collections.emptyList(),
            "read failed"
        );
        assertEquals("暂无法读取日程，点击打开", ExamCalendarWidgetProvider.formatFooterText(ioError, now));
    }
}
