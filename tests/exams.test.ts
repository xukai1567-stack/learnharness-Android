import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	buildMonthCalendarGrid,
	daysUntilExam,
	examDedupKey,
	findActiveExamReminders,
	findNextUpcomingExam,
	parseExamsFile,
} from "../src/core/exams.ts";
import { createBackup, inspectBackup, restoreBackup } from "../src/store/backup.ts";
import { createExam, deleteExam, readExams, updateExam } from "../src/store/exams.ts";

describe("Exams: countdown, calendar, course linking & encrypted backup", () => {
	it("computes calendar countdowns, nearest exam, active reminders, and 42-cell month grids", () => {
		assert.equal(daysUntilExam("2026-12-20", "2026-12-13"), 7);
		assert.equal(daysUntilExam("2026-12-13", "2026-12-13"), 0);
		assert.equal(daysUntilExam("2026-12-10", "2026-12-13"), -3);

		const grid = buildMonthCalendarGrid(2026, 11); // Dec 2026
		assert.equal(grid.length, 42);
		assert.equal(grid.filter((c) => c.inMonth).length, 31);

		const sample = parseExamsFile({
			version: 1,
			exams: [
				{
					id: "exam_past",
					title: "已结束期中",
					date: "2026-12-01",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
				{
					id: "exam_soon",
					title: "线性代数期末",
					date: "2026-12-15",
					time: "09:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
				{
					id: "exam_later",
					title: "大学物理期末",
					date: "2026-12-28",
					reminderDays: 5,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
			],
		}).exams;

		const next = findNextUpcomingExam(sample, "2026-12-13");
		assert.equal(next?.exam.id, "exam_soon");
		assert.equal(next?.daysLeft, 2);

		const reminders = findActiveExamReminders(sample, "2026-12-13");
		assert.equal(reminders.length, 1);
		assert.equal(reminders[0]!.exam.id, "exam_soon");
	});

	it("supports exam CRUD with course linking and encrypted backup replace & merge restore", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-exams-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-exams-b-"));
		const password = "correct-horse-battery-staple";
		try {
			const e1 = createExam(
				{
					title: "高等数学期末",
					date: "2026-12-20",
					time: "14:00",
					courseId: "crs_math",
					courseName: "高等数学",
					location: "A302",
					reminderDays: 7,
				},
				dirA,
			);
			const e2 = createExam({ title: "英语四级", date: "2026-12-14", reminderDays: 3 }, dirA);
			assert.equal(readExams(dirA).length, 2);
			assert.equal(readExams(dirA)[0]!.id, e2.id); // sorted chronologically

			const updated = updateExam(e1.id, { location: "B101", reminderDays: 5 }, dirA);
			assert.equal(updated?.location, "B101");
			assert.equal(updated?.reminderDays, 5);

			// Encrypted backup includes exams.json
			const encrypted = createBackup(dirA, password);
			const inspected = inspectBackup(encrypted, password);
			assert.equal(inspected.summary.exams, 2);

			// Replace restore into dirB
			restoreBackup(dirB, inspected, "replace");
			const restoredB = readExams(dirB);
			assert.equal(restoredB.length, 2);
			assert.equal(restoredB.find((e) => e.id === e1.id)?.courseName, "高等数学");

			// Merge restore: keep dirB's local exam + add new exam from dirA
			const localOnly = createExam({ title: "本地新增考试", date: "2026-12-30" }, dirB);
			deleteExam(e2.id, dirB);
			restoreBackup(dirB, inspected, "merge");
			const mergedB = readExams(dirB);
			assert.equal(mergedB.length, 3);
			assert.ok(mergedB.some((e) => e.id === localOnly.id));
			assert.ok(mergedB.some((e) => e.id === e2.id));
		} finally {
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("parses extracted exam JSON with date/time-range normalization, course auto-matching, and deduplication", async () => {
		const { parseExtractedExamsJson, isValidExamTime, splitExamTimeRange, formatExamTimeRange } = await import("../src/core/exams");
		assert.equal(isValidExamTime("09:00"), true);
		assert.equal(isValidExamTime("09:00-11:00"), true);
		assert.deepEqual(splitExamTimeRange("09:00-11:00"), { start: "09:00", end: "11:00" });
		assert.equal(formatExamTimeRange("09:00", "11:00"), "09:00-11:00");

		const raw = "```json\n{\"exams\":[{\"title\":\"高等数学期末考试\",\"date\":\"2026/6/15\",\"time\":\"9:00 ~ 11:00\",\"location\":\"A302\",\"course\":\"高等数学\"},{\"title\":\"高等数学期末考试\",\"date\":\"2026-06-15\",\"time\":\"09:00-11:00\"},{\"title\":\"线性代数期中\",\"date\":\"2026.5.4\",\"time\":\"14:00至16:00\"}]}\n```";
		const parsed = parseExtractedExamsJson(raw, [{ id: "c1", name: "高等数学" }]);
		assert.equal(parsed.length, 2);
		assert.deepEqual(parsed[0], {
			title: "高等数学期末考试",
			date: "2026-06-15",
			time: "09:00-11:00",
			location: "A302",
			courseId: "c1",
			courseName: "高等数学",
		});
		assert.equal(parsed[1]?.date, "2026-05-04");
		assert.equal(parsed[1]?.time, "14:00-16:00");
		assert.equal(parsed[1]?.courseId, null);
	});

	it("preserves same-day two-session exams via examDedupKey and handles ended, in-progress, and date-only exams", async () => {
		const { parseExtractedExamsJson } = await import("../src/core/exams");
		assert.equal(
			examDedupKey("高等数学", "2026-06-15", "9:00 ~ 10:00"),
			examDedupKey("高等数学", "2026-06-15", "09:00-10:00"),
		);
		assert.notEqual(
			examDedupKey("高等数学", "2026-06-15", "09:00-10:00"),
			examDedupKey("高等数学", "2026-06-15", "14:00-15:00"),
		);

		const twoSessionsRaw = JSON.stringify({
			exams: [
				{ title: "英语口试", date: "2026-06-15", time: "09:00-10:00", location: "A101" },
				{ title: "英语口试", date: "2026-06-15", time: "14:00-15:00", location: "A102" },
				{ title: "英语口试", date: "2026-06-15", time: "9:00 ~ 10:00", location: "A101" },
			],
		});
		const twoSessions = parseExtractedExamsJson(twoSessionsRaw);
		assert.equal(twoSessions.length, 2);
		assert.equal(twoSessions[0]?.time, "09:00-10:00");
		assert.equal(twoSessions[1]?.time, "14:00-15:00");

		const todayExams = parseExamsFile({
			version: 1,
			exams: [
				{
					id: "exam_am",
					title: "上午场",
					date: "2026-12-13",
					time: "09:00-10:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
				{
					id: "exam_pm",
					title: "下午场",
					date: "2026-12-13",
					time: "14:00-15:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
			],
		}).exams;

		// Morning ended (10:30) -> switches to afternoon
		const afterMorning = findNextUpcomingExam(todayExams, new Date(2026, 11, 13, 10, 30));
		assert.equal(afterMorning?.exam.id, "exam_pm");
		assert.equal(afterMorning?.daysLeft, 0);
		assert.equal(afterMorning?.inProgress, undefined);

		// Afternoon in-progress (14:30) -> marks inProgress: true
		const duringAfternoon = findNextUpcomingExam(todayExams, new Date(2026, 11, 13, 14, 30));
		assert.equal(duringAfternoon?.exam.id, "exam_pm");
		assert.equal(duringAfternoon?.daysLeft, 0);
		assert.equal(duringAfternoon?.inProgress, true);

		// Date-only exam retained until end of day (23:59)
		const dateOnlyExams = parseExamsFile({
			version: 1,
			exams: [
				{
					id: "exam_date_only",
					title: "全天考试",
					date: "2026-12-13",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
			],
		}).exams;
		const lateNight = findNextUpcomingExam(dateOnlyExams, new Date(2026, 11, 13, 23, 59));
		assert.equal(lateNight?.exam.id, "exam_date_only");
		assert.equal(lateNight?.daysLeft, 0);
	});

	it("uses half-open [start, end) boundary for adjacent exams and midnight rollover", () => {
		const adjacentExams = parseExamsFile({
			version: 1,
			exams: [
				{
					id: "exam_slot_1",
					title: "第一场",
					date: "2026-12-13",
					time: "09:00-10:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
				{
					id: "exam_slot_2",
					title: "第二场",
					date: "2026-12-13",
					time: "10:00-11:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
				{
					id: "exam_next_day",
					title: "次日考试",
					date: "2026-12-14",
					time: "08:00-10:00",
					reminderDays: 3,
					createdAt: "2026-12-01T00:00:00Z",
					updatedAt: "2026-12-01T00:00:00Z",
				},
			],
		}).exams;

		// At exact start of slot 1 (09:00:00) -> slot 1 is inProgress
		const atStart1 = findNextUpcomingExam(adjacentExams, new Date(2026, 11, 13, 9, 0, 0));
		assert.equal(atStart1?.exam.id, "exam_slot_1");
		assert.equal(atStart1?.inProgress, true);

		// At 09:59:59 -> still slot 1 inProgress
		const beforeEnd1 = findNextUpcomingExam(adjacentExams, new Date(2026, 11, 13, 9, 59, 59));
		assert.equal(beforeEnd1?.exam.id, "exam_slot_1");
		assert.equal(beforeEnd1?.inProgress, true);

		// At exact boundary 10:00:00 -> slot 1 ended, slot 2 is inProgress
		const atBoundary = findNextUpcomingExam(adjacentExams, new Date(2026, 11, 13, 10, 0, 0));
		assert.equal(atBoundary?.exam.id, "exam_slot_2");
		assert.equal(atBoundary?.daysLeft, 0);
		assert.equal(atBoundary?.inProgress, true);

		// At exact end of slot 2 (11:00:00) -> slot 2 ended, moves to next day
		const atEnd2 = findNextUpcomingExam(adjacentExams, new Date(2026, 11, 13, 11, 0, 0));
		assert.equal(atEnd2?.exam.id, "exam_next_day");
		assert.equal(atEnd2?.daysLeft, 1);
		assert.equal(atEnd2?.inProgress, undefined);

		// Midnight rollover: at 00:00:00 on 2026-12-14 -> daysLeft becomes 0
		const atMidnight = findNextUpcomingExam(adjacentExams, new Date(2026, 11, 14, 0, 0, 0));
		assert.equal(atMidnight?.exam.id, "exam_next_day");
		assert.equal(atMidnight?.daysLeft, 0);
		assert.equal(atMidnight?.inProgress, undefined);
	});
});
