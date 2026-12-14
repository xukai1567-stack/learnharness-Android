package ai.learnharness.android;

import org.junit.Test;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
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

    @Test
    public void readExamsDetailedDistinguishesOkEmptyNotFoundIoErrorAndMalformed() throws Exception {
        // Valid empty list -> OK
        ExamStoreReader.ReadResult emptyOk = ExamStoreReader.parseExamsJsonDetailed("{\"version\":1,\"exams\":[]}");
        assertEquals(ExamStoreReader.ReadStatus.OK, emptyOk.status);
        assertTrue(emptyOk.exams.isEmpty());
        assertNull(emptyOk.error);

        // Malformed JSON / empty string / non-object root / non-array exams -> MALFORMED
        assertEquals(ExamStoreReader.ReadStatus.MALFORMED, ExamStoreReader.parseExamsJsonDetailed("").status);
        assertEquals(ExamStoreReader.ReadStatus.MALFORMED, ExamStoreReader.parseExamsJsonDetailed("{not valid").status);
        assertEquals(ExamStoreReader.ReadStatus.MALFORMED, ExamStoreReader.parseExamsJsonDetailed("[]").status);
        assertEquals(ExamStoreReader.ReadStatus.MALFORMED, ExamStoreReader.parseExamsJsonDetailed("{\"exams\":{}}").status);
        assertEquals(ExamStoreReader.ReadStatus.MALFORMED, ExamStoreReader.parseExamsJsonDetailed("{\"version\":1}").status);

        // Non-existent file -> NOT_FOUND
        File missing = new File(System.getProperty("java.io.tmpdir"), "lh-nonexistent-exams-" + System.nanoTime() + ".json");
        ExamStoreReader.ReadResult notFound = ExamStoreReader.readExamsFromFileDetailed(missing);
        assertEquals(ExamStoreReader.ReadStatus.NOT_FOUND, notFound.status);
        assertTrue(notFound.exams.isEmpty());

        // Directory instead of regular file -> IO_ERROR
        File dir = Files.createTempDirectory("lh-exams-dir-").toFile();
        try {
            ExamStoreReader.ReadResult ioErr = ExamStoreReader.readExamsFromFileDetailed(dir);
            assertEquals(ExamStoreReader.ReadStatus.IO_ERROR, ioErr.status);
            assertTrue(ioErr.exams.isEmpty());
            assertNotNull(ioErr.error);
        } finally {
            dir.delete();
        }
    }

    @Test
    public void halfOpenBoundaryHandlesAdjacentExamsWidgetRefreshAndMidnightRollover() {
        ExamStoreReader.ExamItem slot1 = new ExamStoreReader.ExamItem(
            "e_slot1", "第一场", "2026-06-15", "09:00-10:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem slot2 = new ExamStoreReader.ExamItem(
            "e_slot2", "第二场", "2026-06-15", "10:00-11:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem nextDay = new ExamStoreReader.ExamItem(
            "e_next", "次日考试", "2026-06-16", "08:00-10:00", null, null, "", "", 3);
        List<ExamStoreReader.ExamItem> exams = Arrays.asList(slot2, nextDay, slot1);

        // At 09:59:59 -> slot1 still inProgress
        ExamStoreReader.NextUpcomingExam beforeBoundary = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 9, 59, 59));
        assertNotNull(beforeBoundary);
        assertEquals("e_slot1", beforeBoundary.exam.id);
        assertTrue(beforeBoundary.inProgress);
        assertFalse(ExamStoreReader.isExamEnded(slot1, LocalDateTime.of(2026, 6, 15, 9, 59, 59)));

        // At exact 10:00:00 -> slot1 ended, slot2 is inProgress
        ExamStoreReader.NextUpcomingExam atBoundary = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 15, 10, 0, 0));
        assertNotNull(atBoundary);
        assertEquals("e_slot2", atBoundary.exam.id);
        assertEquals(0, atBoundary.daysLeft);
        assertTrue(atBoundary.inProgress);
        assertTrue(ExamStoreReader.isExamEnded(slot1, LocalDateTime.of(2026, 6, 15, 10, 0, 0)));
        assertFalse(ExamStoreReader.isExamEnded(slot2, LocalDateTime.of(2026, 6, 15, 10, 0, 0)));

        // Widget refresh boundary during slot1 (09:30) is exact 10:00 (not 10:01)
        assertEquals(
            LocalDateTime.of(2026, 6, 15, 10, 0),
            ExamStoreReader.computeNextWidgetRefreshTime(exams, LocalDateTime.of(2026, 6, 15, 9, 30))
        );
        // Widget refresh boundary during slot2 (10:00) is exact 11:00 (not 11:01)
        assertEquals(
            LocalDateTime.of(2026, 6, 15, 11, 0),
            ExamStoreReader.computeNextWidgetRefreshTime(exams, LocalDateTime.of(2026, 6, 15, 10, 0))
        );
        // After slot2 ends at 11:00 -> next refresh is midnight rollover (next day 00:01)
        assertEquals(
            LocalDateTime.of(2026, 6, 16, 0, 1),
            ExamStoreReader.computeNextWidgetRefreshTime(exams, LocalDateTime.of(2026, 6, 15, 11, 0))
        );

        // Midnight rollover at 00:00:00 on 2026-06-16 -> nextDay has daysLeft == 0
        ExamStoreReader.NextUpcomingExam atMidnight = ExamStoreReader.findNextUpcomingExam(
            exams, LocalDateTime.of(2026, 6, 16, 0, 0, 0));
        assertNotNull(atMidnight);
        assertEquals("e_next", atMidnight.exam.id);
        assertEquals(0, atMidnight.daysLeft);
        assertFalse(atMidnight.inProgress);
    }

    @Test
    public void delayedNotificationBodyComputesDynamicTextFromActualTime() {
        // On-time delivery (08:00 for 09:00 exam, 60 min before start)
        String onTime = ExamReminderReceiver.buildNotificationBody(
            "2026-06-20", "09:00-11:00", "教三 201",
            ExamStoreReader.KIND_BEFORE_START, 3,
            LocalDateTime.of(2026, 6, 20, 8, 0)
        );
        assertTrue(onTime.contains("1 小时后开考（09:00）"));
        assertTrue(onTime.contains("教三 201"));

        // Delayed delivery (08:45 for 09:00 exam, 15 min before start) -> must NOT say "1 小时后开考"
        String late = ExamReminderReceiver.buildNotificationBody(
            "2026-06-20", "09:00-11:00", "教三 201",
            ExamStoreReader.KIND_BEFORE_START, 3,
            LocalDateTime.of(2026, 6, 20, 8, 45)
        );
        assertFalse(late.contains("1 小时后开考"));
        assertTrue(late.contains("即将开考（09:00 开始）"));

        // Delivered after exam started (09:10 for 09:00-11:00 exam)
        String afterStart = ExamReminderReceiver.buildNotificationBody(
            "2026-06-20", "09:00-11:00", "教三 201",
            ExamStoreReader.KIND_BEFORE_START, 3,
            LocalDateTime.of(2026, 6, 20, 9, 10)
        );
        assertFalse(afterStart.contains("1 小时后开考"));
        assertTrue(afterStart.contains("考试已于 09:00 开始"));

        // Early delivery on same day (06:00 for 09:00 exam)
        String early = ExamReminderReceiver.buildNotificationBody(
            "2026-06-20", "09:00-11:00", "",
            ExamStoreReader.KIND_BEFORE_START, 3,
            LocalDateTime.of(2026, 6, 20, 6, 0)
        );
        assertTrue(early.contains("今日 09:00 开考"));
    }

    @Test
    public void receiverRevalidationSuppressesDeletedRescheduledEndedAndDisabledExams() {
        ExamStoreReader.ExamItem live = new ExamStoreReader.ExamItem(
            "e1", "高等数学（更新）", "2026-06-20", "09:00-11:00", null, null, "新教室 302", "", 3);
        ExamStoreReader.ReadResult okWithLive = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.singletonList(live), null);

        // Matching, not ended -> deliver using refreshed live metadata
        ExamReminderReceiver.DeliveryDecision valid = ExamReminderReceiver.evaluateReminderDelivery(
            okWithLive, "e1", "2026-06-20", "09:00-11:00", "旧标题", "旧教室", 3,
            LocalDateTime.of(2026, 6, 20, 8, 15));
        assertTrue(valid.shouldDeliver);
        assertFalse(valid.shouldResync);
        assertEquals("高等数学（更新）", valid.title);
        assertEquals("新教室 302", valid.location);

        // Deleted exam -> skip and resync
        ExamStoreReader.ReadResult okEmpty = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.emptyList(), null);
        ExamReminderReceiver.DeliveryDecision deleted = ExamReminderReceiver.evaluateReminderDelivery(
            okEmpty, "e1", "2026-06-20", "09:00-11:00", "高等数学", "", 3,
            LocalDateTime.of(2026, 6, 20, 8, 15));
        assertFalse(deleted.shouldDeliver);
        assertTrue(deleted.shouldResync);

        // Rescheduled time -> skip and resync
        ExamReminderReceiver.DeliveryDecision rescheduled = ExamReminderReceiver.evaluateReminderDelivery(
            okWithLive, "e1", "2026-06-20", "14:00-16:00", "高等数学", "", 3,
            LocalDateTime.of(2026, 6, 20, 8, 15));
        assertFalse(rescheduled.shouldDeliver);
        assertTrue(rescheduled.shouldResync);

        // Already ended at exact end time 11:00 -> skip and resync
        ExamReminderReceiver.DeliveryDecision ended = ExamReminderReceiver.evaluateReminderDelivery(
            okWithLive, "e1", "2026-06-20", "09:00-11:00", "高等数学", "", 3,
            LocalDateTime.of(2026, 6, 20, 11, 0));
        assertFalse(ended.shouldDeliver);
        assertTrue(ended.shouldResync);

        // Transient IO_ERROR: deliver if scheduled exam not ended, suppress if already ended
        ExamStoreReader.ReadResult ioErr = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.IO_ERROR, Collections.emptyList(), "disk busy");
        assertTrue(ExamReminderReceiver.evaluateReminderDelivery(
            ioErr, "e1", "2026-06-20", "09:00-11:00", "高等数学", "", 3,
            LocalDateTime.of(2026, 6, 20, 8, 30)).shouldDeliver);
        assertFalse(ExamReminderReceiver.evaluateReminderDelivery(
            ioErr, "e1", "2026-06-20", "09:00-11:00", "高等数学", "", 3,
            LocalDateTime.of(2026, 6, 20, 11, 0)).shouldDeliver);
    }

    @Test
    public void schedulerPlanSyncPreservesOnReadErrorAndDiffsAndForcesOnBoot() {
        ZoneId zone = ZoneId.of("Asia/Shanghai");
        LocalDateTime now = LocalDateTime.of(2026, 6, 15, 10, 0);
        ExamStoreReader.ExamItem e1 = new ExamStoreReader.ExamItem(
            "e1", "高等数学", "2026-06-20", "09:00-11:00", null, null, "教三 201", "", 3);
        ExamStoreReader.ExamItem e2 = new ExamStoreReader.ExamItem(
            "e2", "线性代数", "2026-06-25", "14:00-16:00", null, null, "教二 101", "", 2);

        // Initial sync schedules 4 triggers (2 per exam)
        ExamStoreReader.ReadResult okBoth = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Arrays.asList(e1, e2), null);
        ExamReminderScheduler.SyncPlan initial = ExamReminderScheduler.planSync(
            okBoth, Collections.emptyMap(), 0, now, zone, false);
        assertFalse(initial.preserveExisting);
        assertTrue(initial.diff.toCancel.isEmpty());
        assertEquals(4, initial.diff.toSchedule.size());
        assertEquals(4, initial.nextSignatures.size());

        // Repeated sync with unchanged exams schedules 0 and cancels 0
        ExamReminderScheduler.SyncPlan unchanged = ExamReminderScheduler.planSync(
            okBoth, initial.nextSignatures, 0, now, zone, false);
        assertFalse(unchanged.preserveExisting);
        assertTrue(unchanged.diff.toCancel.isEmpty());
        assertTrue(unchanged.diff.toSchedule.isEmpty());

        // BOOT_COMPLETED (forceReschedule = true) unconditionally reschedules all 4 alarms
        ExamReminderScheduler.SyncPlan bootPlan = ExamReminderScheduler.planSync(
            okBoth, initial.nextSignatures, 0, now, zone, true);
        assertFalse(bootPlan.preserveExisting);
        assertTrue(bootPlan.diff.toCancel.isEmpty());
        assertEquals(4, bootPlan.diff.toSchedule.size());

        // MALFORMED / IO_ERROR preserves all existing signatures and schedules bounded retries
        ExamStoreReader.ReadResult malformed = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.MALFORMED, Collections.emptyList(), "truncated json");
        ExamReminderScheduler.SyncPlan retry1 = ExamReminderScheduler.planSync(
            malformed, initial.nextSignatures, 0, now, zone, false);
        assertTrue(retry1.preserveExisting);
        assertTrue(retry1.diff.toCancel.isEmpty());
        assertTrue(retry1.diff.toSchedule.isEmpty());
        assertEquals(initial.nextSignatures, retry1.nextSignatures);
        assertEquals(ExamReminderScheduler.RETRY_BACKOFF_MS[0], retry1.retryDelayMs);
        assertEquals(1, retry1.nextRetryCount);

        // Exhausted retries (retryCount == MAX_SYNC_RETRIES) stops scheduling retries
        ExamReminderScheduler.SyncPlan exhausted = ExamReminderScheduler.planSync(
            malformed, initial.nextSignatures, ExamReminderScheduler.MAX_SYNC_RETRIES, now, zone, false);
        assertTrue(exhausted.preserveExisting);
        assertEquals(-1L, exhausted.retryDelayMs);

        // Updating e1 time + deleting e2 -> cancels only e2's 2 codes, reschedules only e1's changed trigger(s)
        ExamStoreReader.ExamItem e1Moved = new ExamStoreReader.ExamItem(
            "e1", "高等数学", "2026-06-20", "10:00-12:00", null, null, "教三 201", "", 3);
        ExamStoreReader.ReadResult okUpdated = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.singletonList(e1Moved), null);
        ExamReminderScheduler.SyncPlan diffPlan = ExamReminderScheduler.planSync(
            okUpdated, initial.nextSignatures, 2, now, zone, false);
        assertFalse(diffPlan.preserveExisting);
        assertEquals(0, diffPlan.nextRetryCount);
        assertEquals(2, diffPlan.diff.toCancel.size());
        assertTrue(diffPlan.diff.toCancel.contains(ExamReminderScheduler.requestCodeFor("e2", ExamStoreReader.KIND_ADVANCE)));
        assertTrue(diffPlan.diff.toCancel.contains(ExamReminderScheduler.requestCodeFor("e2", ExamStoreReader.KIND_BEFORE_START)));
        assertEquals(2, diffPlan.diff.toSchedule.size()); // e1's signature includes time, so both e1 triggers update

        // Valid empty list (user deleted all exams) -> cancels all remaining alarms cleanly
        ExamStoreReader.ReadResult okEmpty = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.emptyList(), null);
        ExamReminderScheduler.SyncPlan wiped = ExamReminderScheduler.planSync(
            okEmpty, diffPlan.nextSignatures, 0, now, zone, false);
        assertFalse(wiped.preserveExisting);
        assertEquals(2, wiped.diff.toCancel.size());
        assertTrue(wiped.diff.toSchedule.isEmpty());
        assertTrue(wiped.nextSignatures.isEmpty());
    }

    @Test
    public void widgetStateAvoidsEmptyMessageOnReadErrors() {
        LocalDateTime now = LocalDateTime.of(2026, 6, 15, 10, 0);
        ExamStoreReader.ReadResult ioErr = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.IO_ERROR, Collections.emptyList(), "read failed");
        ExamWidgetProvider.WidgetState errState = ExamWidgetProvider.resolveWidgetState(ioErr, now);
        assertEquals(ExamWidgetProvider.WidgetState.Kind.ERROR, errState.kind);
        assertFalse(errState.title.contains("暂无待考"));

        ExamStoreReader.ReadResult emptyOk = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.emptyList(), null);
        ExamWidgetProvider.WidgetState emptyState = ExamWidgetProvider.resolveWidgetState(emptyOk, now);
        assertEquals(ExamWidgetProvider.WidgetState.Kind.EMPTY, emptyState.kind);
        assertTrue(emptyState.title.contains("暂无待考"));
        assertEquals("—", emptyState.countdownNum);
        assertEquals("无待考", emptyState.countdownUnit);
    }

    @Test
    public void widgetCountdownTileHelpersAndHeadersCoverAllStates() {
        ExamStoreReader.ExamItem exam = new ExamStoreReader.ExamItem(
            "exam_tile", "编译原理", "2026-06-20", "09:00-11:00", null, null, "教二 202", "", 3);

        // In progress (daysLeft == 0 && inProgress)
        ExamStoreReader.NextUpcomingExam live = new ExamStoreReader.NextUpcomingExam(exam, 0, true);
        assertEquals("LIVE", ExamWidgetProvider.formatCountdownNumber(live));
        assertEquals("进行中", ExamWidgetProvider.formatCountdownUnit(live));

        // Today (daysLeft == 0 && !inProgress)
        ExamStoreReader.NextUpcomingExam today = new ExamStoreReader.NextUpcomingExam(exam, 0, false);
        assertEquals("今", ExamWidgetProvider.formatCountdownNumber(today));
        assertEquals("今天", ExamWidgetProvider.formatCountdownUnit(today));

        // Tomorrow (daysLeft == 1)
        ExamStoreReader.NextUpcomingExam tomorrow = new ExamStoreReader.NextUpcomingExam(exam, 1, false);
        assertEquals("1", ExamWidgetProvider.formatCountdownNumber(tomorrow));
        assertEquals("天后", ExamWidgetProvider.formatCountdownUnit(tomorrow));

        // Multiple days left (daysLeft > 1)
        ExamStoreReader.NextUpcomingExam multiDay = new ExamStoreReader.NextUpcomingExam(exam, 7, false);
        assertEquals("7", ExamWidgetProvider.formatCountdownNumber(multiDay));
        assertEquals("天后", ExamWidgetProvider.formatCountdownUnit(multiDay));

        // Empty (null)
        assertEquals("—", ExamWidgetProvider.formatCountdownNumber(null));
        assertEquals("无待考", ExamWidgetProvider.formatCountdownUnit(null));

        // resolveWidgetState populates header, countdownNum, countdownUnit accurately
        ExamStoreReader.ReadResult ok = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, Collections.singletonList(exam), null);

        ExamWidgetProvider.WidgetState inProgressState = ExamWidgetProvider.resolveWidgetState(
            ok, LocalDateTime.of(2026, 6, 20, 9, 30));
        assertEquals(ExamWidgetProvider.WidgetState.Kind.UPCOMING, inProgressState.kind);
        assertEquals("正在考试", inProgressState.header);
        assertEquals("LIVE", inProgressState.countdownNum);
        assertEquals("进行中", inProgressState.countdownUnit);

        ExamWidgetProvider.WidgetState upcomingState = ExamWidgetProvider.resolveWidgetState(
            ok, LocalDateTime.of(2026, 6, 17, 9, 30));
        assertEquals(ExamWidgetProvider.WidgetState.Kind.UPCOMING, upcomingState.kind);
        assertEquals("下一场考试", upcomingState.header);
        assertEquals("3", upcomingState.countdownNum);
        assertEquals("天后", upcomingState.countdownUnit);
    }

    @Test
    public void listUpcomingExamsPreservesSameDayMultiSessionsSkipsEndedAndRespectsLimit() {
        ExamStoreReader.ExamItem pastDay = new ExamStoreReader.ExamItem(
            "e_past", "历史考试", "2026-12-13", "09:00-11:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem endedToday = new ExamStoreReader.ExamItem(
            "e_ended", "早场已结束", "2026-12-14", "08:00-10:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem liveToday = new ExamStoreReader.ExamItem(
            "e_live", "高等数学", "2026-12-14", "10:00-12:00", null, null, "教一 101", "", 3);
        ExamStoreReader.ExamItem afternoonToday = new ExamStoreReader.ExamItem(
            "e_aft", "线性代数", "2026-12-14", "14:00-16:00", null, null, "教二 202", "", 3);
        ExamStoreReader.ExamItem tomorrow = new ExamStoreReader.ExamItem(
            "e_tom", "细胞生物学", "2026-12-15", "09:00-11:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem nextWeek = new ExamStoreReader.ExamItem(
            "e_week", "计算机网络", "2026-12-19", "09:00-11:00", null, null, "", "", 3);
        ExamStoreReader.ExamItem dateOnlyFuture = new ExamStoreReader.ExamItem(
            "e_future", "毕业答辩", "2026-12-25", "", null, null, "", "", 3);

        List<ExamStoreReader.ExamItem> unordered = Arrays.asList(
            dateOnlyFuture, nextWeek, afternoonToday, pastDay, tomorrow, endedToday, liveToday
        );

        // At 10:00:00 -> endedToday is ended under [start, end), liveToday is inProgress,
        // afternoonToday (same day!) is preserved right after liveToday
        LocalDateTime now = LocalDateTime.of(2026, 12, 14, 10, 0, 0);

        List<ExamStoreReader.NextUpcomingExam> allFive = ExamStoreReader.listUpcomingExams(unordered, now, 5);
        assertEquals(5, allFive.size());
        assertEquals("e_live", allFive.get(0).exam.id);
        assertEquals(0, allFive.get(0).daysLeft);
        assertTrue(allFive.get(0).inProgress);

        assertEquals("e_aft", allFive.get(1).exam.id);
        assertEquals(0, allFive.get(1).daysLeft);
        assertFalse(allFive.get(1).inProgress);

        assertEquals("e_tom", allFive.get(2).exam.id);
        assertEquals(1, allFive.get(2).daysLeft);
        assertFalse(allFive.get(2).inProgress);

        assertEquals("e_week", allFive.get(3).exam.id);
        assertEquals(5, allFive.get(3).daysLeft);

        assertEquals("e_future", allFive.get(4).exam.id);
        assertEquals(11, allFive.get(4).daysLeft);

        // Limit strictly respected
        List<ExamStoreReader.NextUpcomingExam> limited = ExamStoreReader.listUpcomingExams(unordered, now, 3);
        assertEquals(3, limited.size());
        assertEquals("e_live", limited.get(0).exam.id);
        assertEquals("e_aft", limited.get(1).exam.id);
        assertEquals("e_tom", limited.get(2).exam.id);

        // Zero / negative / null edge cases
        assertTrue(ExamStoreReader.listUpcomingExams(unordered, now, 0).isEmpty());
        assertTrue(ExamStoreReader.listUpcomingExams(unordered, now, -2).isEmpty());
        assertTrue(ExamStoreReader.listUpcomingExams(null, now, 3).isEmpty());
        assertTrue(ExamStoreReader.listUpcomingExams(unordered, null, 3).isEmpty());

        // resolveWidgetState binds hero + secondary rows according to maxSecondary
        ExamStoreReader.ReadResult ok = new ExamStoreReader.ReadResult(
            ExamStoreReader.ReadStatus.OK, unordered, null);

        ExamWidgetProvider.WidgetState compactState = ExamWidgetProvider.resolveWidgetState(ok, now, 0);
        assertEquals("高等数学", compactState.title);
        assertTrue(compactState.secondaryRows.isEmpty());

        ExamWidgetProvider.WidgetState mediumState = ExamWidgetProvider.resolveWidgetState(ok, now, 2);
        assertEquals("高等数学", mediumState.title);
        assertEquals(2, mediumState.secondaryRows.size());
        assertEquals("线性代数", mediumState.secondaryRows.get(0).title);
        assertEquals("12-14 14:00", mediumState.secondaryRows.get(0).meta);
        assertEquals("今天", mediumState.secondaryRows.get(0).countdown);
        assertEquals("细胞生物学", mediumState.secondaryRows.get(1).title);
        assertEquals("12-15 09:00", mediumState.secondaryRows.get(1).meta);
        assertEquals("明天", mediumState.secondaryRows.get(1).countdown);

        ExamWidgetProvider.WidgetState tallState = ExamWidgetProvider.resolveWidgetState(ok, now, 4);
        assertEquals(4, tallState.secondaryRows.size());
        assertEquals("计算机网络", tallState.secondaryRows.get(2).title);
        assertEquals("12-19 09:00", tallState.secondaryRows.get(2).meta);
        assertEquals("5天后", tallState.secondaryRows.get(2).countdown);
        assertEquals("毕业答辩", tallState.secondaryRows.get(3).title);
        assertEquals("12-25", tallState.secondaryRows.get(3).meta);
        assertEquals("11天后", tallState.secondaryRows.get(3).countdown);
    }

    @Test
    public void secondaryRowCapacityAdaptsToWidgetHeightDp() {
        // < 160 -> 0 (4x2 hero only)
        assertEquals(0, ExamWidgetProvider.secondaryRowCapacityForHeightDp(0));
        assertEquals(0, ExamWidgetProvider.secondaryRowCapacityForHeightDp(110));
        assertEquals(0, ExamWidgetProvider.secondaryRowCapacityForHeightDp(159));

        // 160..249 -> 2 (4x3 hero + up to 2 secondary)
        assertEquals(2, ExamWidgetProvider.secondaryRowCapacityForHeightDp(160));
        assertEquals(2, ExamWidgetProvider.secondaryRowCapacityForHeightDp(200));
        assertEquals(2, ExamWidgetProvider.secondaryRowCapacityForHeightDp(249));

        // >= 250 -> 4 (4x4 hero + up to 4 secondary)
        assertEquals(4, ExamWidgetProvider.secondaryRowCapacityForHeightDp(250));
        assertEquals(4, ExamWidgetProvider.secondaryRowCapacityForHeightDp(320));
    }
}
