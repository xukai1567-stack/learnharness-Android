package ai.learnharness.android;

import org.junit.Test;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.LocalDateTime;
import java.util.Arrays;
import java.util.List;
import static org.junit.Assert.*;

public class ExamReminderAndWidgetTest {

    @Test
    public void parseExamsJsonReadsValidRecordsAndSkipsInvalid() throws Exception {
        String json = "{\n"
            + "  \"version\": 1,\n"
            + "  \"exams\": [\n"
            + "    {\n"
            + "      \"id\": \"exam_001\",\n"
            + "      \"title\": \"高等数学\\u671f末\",\n"
            + "      \"date\": \"2026-06-20\",\n"
            + "      \"time\": \"09:00-11:00\",\n"
            + "      \"courseId\": \"course_math\",\n"
            + "      \"courseName\": \"高等数学\",\n"
            + "      \"location\": \"教三 201\",\n"
            + "      \"notes\": \"带计算器\",\n"
            + "      \"reminderDays\": 3\n"
            + "    },\n"
            + "    {\n"
            + "      \"id\": \"exam_002\",\n"
            + "      \"title\": \"线性代数\",\n"
            + "      \"date\": \"2026-06-25\"\n"
            + "    },\n"
            + "    {\n"
            + "      \"id\": \"bad_date\",\n"
            + "      \"title\": \"Invalid\",\n"
            + "      \"date\": \"2026-99-99\"\n"
            + "    }\n"
            + "  ]\n"
            + "}";

        File tmp = Files.createTempFile("lh-exams-test-", ".json").toFile();
        try {
            Files.write(tmp.toPath(), json.getBytes(StandardCharsets.UTF_8));
            List<ExamStoreReader.ExamItem> items = ExamStoreReader.readExamsFromFile(tmp);
            assertEquals(2, items.size());

            ExamStoreReader.ExamItem first = items.get(0);
            assertEquals("exam_001", first.id);
            assertEquals("高等数学期末", first.title);
            assertEquals("2026-06-20", first.date);
            assertEquals("09:00-11:00", first.time);
            assertEquals("教三 201", first.location);
            assertEquals(3, first.reminderDays);

            ExamStoreReader.ExamItem second = items.get(1);
            assertEquals("exam_002", second.id);
            assertEquals("", second.time);
            assertEquals(3, second.reminderDays); // defaults to 3
        } finally {
            tmp.delete();
        }

        assertTrue(ExamStoreReader.parseExamsJson("{not valid json").isEmpty());
        assertTrue(ExamStoreReader.parseExamsJson("").isEmpty());
    }

    @Test
    public void findNextUpcomingExamHandlesEndedInProgressUpcomingAndDateOnly() {
        ExamStoreReader.ExamItem past = new ExamStoreReader.ExamItem(
            "e_past", "历史考试", "2026-06-14", "09:00-11:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem morning = new ExamStoreReader.ExamItem(
            "e_morn", "英语听力", "2026-06-15", "09:00-11:00", null, null, "外语楼 101", "", 3);
        ExamStoreReader.ExamItem afternoon = new ExamStoreReader.ExamItem(
            "e_aft", "数据结构", "2026-06-15", "14:00-16:00", null, null, "教二 305", "", 2);
        ExamStoreReader.ExamItem dateOnlyToday = new ExamStoreReader.ExamItem(
            "e_day", "实验答辩", "2026-06-15", "", null, null, "实验楼", "", 1);
        ExamStoreReader.ExamItem tomorrow = new ExamStoreReader.ExamItem(
            "e_tom", "操作系统", "2026-06-16", "08:30-10:30", null, null, "教一 102", "", 3);

        List<ExamStoreReader.ExamItem> exams = Arrays.asList(tomorrow, dateOnlyToday, afternoon, past, morning);

        // Before morning exam starts -> morning is upcoming
        ExamStoreReader.NextUpcomingExam r1 = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 8, 15));
        assertNotNull(r1);
        assertEquals("e_morn", r1.exam.id);
        assertEquals(0, r1.daysLeft);
        assertFalse(r1.inProgress);

        // During morning exam -> morning is inProgress
        ExamStoreReader.NextUpcomingExam r2 = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 10, 0));
        assertNotNull(r2);
        assertEquals("e_morn", r2.exam.id);
        assertEquals(0, r2.daysLeft);
        assertTrue(r2.inProgress);
        assertEquals("进行中", ExamWidgetProvider.formatCountdownBadge(r2));

        // After morning ended, before afternoon -> afternoon is upcoming
        ExamStoreReader.NextUpcomingExam r3 = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 11, 5));
        assertNotNull(r3);
        assertEquals("e_aft", r3.exam.id);
        assertEquals(0, r3.daysLeft);
        assertFalse(r3.inProgress);
        assertEquals("今天", ExamWidgetProvider.formatCountdownBadge(r3));

        // After afternoon ended -> date-only exam today is still kept until end of day
        ExamStoreReader.NextUpcomingExam r4 = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 22, 30));
        assertNotNull(r4);
        assertEquals("e_day", r4.exam.id);
        assertEquals(0, r4.daysLeft);
        assertFalse(r4.inProgress);

        // If only timed exams exist and both ended -> moves to tomorrow
        List<ExamStoreReader.ExamItem> timedOnly = Arrays.asList(past, morning, afternoon, tomorrow);
        ExamStoreReader.NextUpcomingExam r5 = ExamStoreReader.findNextUpcomingExam(
            timedOnly, LocalDateTime.of(2026, 6, 15, 17, 0));
        assertNotNull(r5);
        assertEquals("e_tom", r5.exam.id);
        assertEquals(1, r5.daysLeft);
        assertFalse(r5.inProgress);
        assertEquals("明天", ExamWidgetProvider.formatCountdownBadge(r5));
    }

    @Test
    public void computeReminderTriggersCoversAdvanceBeforeStartDateOnlyAndDisabled() {
        ExamStoreReader.ExamItem timed = new ExamStoreReader.ExamItem(
            "e1", "高等数学", "2026-06-20", "09:30-11:30", null, null, "教三 201", "", 3);

        // Well before both triggers -> returns advance (June 17 08:30) and 1h before start (June 20 08:30)
        List<ExamStoreReader.ReminderTrigger> t1 = ExamStoreReader.computeReminderTriggers(
            timed, LocalDateTime.of(2026, 6, 15, 10, 0));
        assertEquals(2, t1.size());
        assertEquals(ExamStoreReader.KIND_ADVANCE, t1.get(0).kind);
        assertEquals(LocalDateTime.of(2026, 6, 17, 8, 30), t1.get(0).triggerTime);
        assertEquals(ExamStoreReader.KIND_BEFORE_START, t1.get(1).kind);
        assertEquals(LocalDateTime.of(2026, 6, 20, 8, 30), t1.get(1).triggerTime);

        // After advance trigger passed -> only 1h before start remains
        List<ExamStoreReader.ReminderTrigger> t2 = ExamStoreReader.computeReminderTriggers(
            timed, LocalDateTime.of(2026, 6, 18, 9, 0));
        assertEquals(1, t2.size());
        assertEquals(ExamStoreReader.KIND_BEFORE_START, t2.get(0).kind);
        assertEquals(LocalDateTime.of(2026, 6, 20, 8, 30), t2.get(0).triggerTime);

        // Date-only with reminderDays == 0 -> 08:00 on exam date
        ExamStoreReader.ExamItem dateOnly = new ExamStoreReader.ExamItem(
            "e2", "课程论文", "2026-06-22", "", null, null, "", "", 0);
        List<ExamStoreReader.ReminderTrigger> t3 = ExamStoreReader.computeReminderTriggers(
            dateOnly, LocalDateTime.of(2026, 6, 21, 20, 0));
        assertEquals(1, t3.size());
        assertEquals(ExamStoreReader.KIND_DAY_OF, t3.get(0).kind);
        assertEquals(LocalDateTime.of(2026, 6, 22, 8, 0), t3.get(0).triggerTime);

        // reminderDays < 0 disables reminders completely
        ExamStoreReader.ExamItem disabled = new ExamStoreReader.ExamItem(
            "e3", "免提醒测试", "2026-06-25", "10:00-12:00", null, null, "", "", -1);
        assertTrue(ExamStoreReader.computeReminderTriggers(
            disabled, LocalDateTime.of(2026, 6, 15, 0, 0)).isEmpty());
    }

    @Test
    public void widgetHelpersAndInitialPathValidation() {
        ExamStoreReader.ExamItem exam = new ExamStoreReader.ExamItem(
            "exam_42", "离散数学", "2026-06-25", "14:00-16:00", null, null, "教一 301", "", 3);
        ExamStoreReader.NextUpcomingExam next = new ExamStoreReader.NextUpcomingExam(exam, 5, false);

        assertEquals("还有 5 天", ExamWidgetProvider.formatCountdownBadge(next));
        assertEquals("2026-06-25 14:00-16:00\n教一 301", ExamWidgetProvider.formatExamDetails(exam));
        assertEquals("/exams?review=exam_42", ExamWidgetProvider.buildReviewPath(next));
        assertEquals("/exams?review=next", ExamWidgetProvider.buildReviewPath(null));

        assertEquals("/exams", MainActivity.sanitizeInitialPath("/exams"));
        assertEquals("/exams?review=exam_42", MainActivity.sanitizeInitialPath("  /exams?review=exam_42  "));
        assertNull(MainActivity.sanitizeInitialPath("//evil.example/phish"));
        assertNull(MainActivity.sanitizeInitialPath("https://evil.example"));
        assertNull(MainActivity.sanitizeInitialPath("exams"));
        assertNull(MainActivity.sanitizeInitialPath("/exams\nfoo"));
        assertNull(MainActivity.sanitizeInitialPath(""));
        assertNull(MainActivity.sanitizeInitialPath(null));
    }
}
