import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import {
	clampExamReminderDays,
	CURRENT_EXAMS_VERSION,
	isValidExamDate,
	isValidExamTime,
	parseExamsFile,
	sortExamsChronologically,
	type ExamRecord,
	type ExamsFile,
} from "../core/exams.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

const EXAMS_FILENAME = "exams.json";
const EXAMS_TOMBSTONES_FILENAME = "exams-tombstones.json";

function examsFilePath(dataDir = PATHS.data): string {
	return path.join(dataDir, EXAMS_FILENAME);
}

function examsTombstonesFilePath(dataDir = PATHS.data): string {
	return path.join(dataDir, EXAMS_TOMBSTONES_FILENAME);
}

export function readExamTombstones(dataDir = PATHS.data): Record<string, string> {
	const file = examsTombstonesFilePath(dataDir);
	try {
		if (!fs.existsSync(file)) return {};
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw)) {
			if (typeof k === "string" && typeof v === "string" && v.trim()) {
				out[k] = v;
			}
		}
		return out;
	} catch {
		return {};
	}
}

export function writeExamTombstones(tombstones: Record<string, string>, dataDir = PATHS.data): void {
	const file = examsTombstonesFilePath(dataDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, `${JSON.stringify(tombstones, null, "\t")}\n`, { allowInPlaceFallback: true });
}

function readExamsFileStrict(dataDir = PATHS.data): ExamsFile {
	const file = examsFilePath(dataDir);
	if (!fs.existsSync(file)) return { version: CURRENT_EXAMS_VERSION, exams: [] };
	const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
	return parseExamsFile(raw);
}

function writeExamsFile(fileData: ExamsFile, dataDir = PATHS.data): void {
	const file = examsFilePath(dataDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, `${JSON.stringify(fileData, null, "\t")}\n`, { allowInPlaceFallback: true });
}

export function readExams(dataDir = PATHS.data): ExamRecord[] {
	try {
		return sortExamsChronologically(readExamsFileStrict(dataDir).exams);
	} catch {
		return [];
	}
}

export function createExam(
	input: {
		title: string;
		date: string;
		time?: string;
		courseId?: string | null;
		courseName?: string;
		location?: string;
		notes?: string;
		reminderDays?: number;
	},
	dataDir = PATHS.data,
): ExamRecord {
	const title = input.title.trim().slice(0, 200);
	if (!title) throw new Error("请输入考试名称");
	const date = input.date.trim();
	if (!isValidExamDate(date)) throw new Error("考试日期格式无效（应为 YYYY-MM-DD）");

	const time = input.time?.trim() || undefined;
	if (time !== undefined && !isValidExamTime(time)) {
		throw new Error("考试时间格式无效（应为 HH:MM）");
	}

	const now = new Date().toISOString();
	const record: ExamRecord = {
		id: `exam_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		title,
		date,
		...(time !== undefined ? { time } : {}),
		...(input.courseId !== undefined ? { courseId: input.courseId || null } : {}),
		...(input.courseName?.trim() ? { courseName: input.courseName.trim().slice(0, 120) } : {}),
		...(input.location?.trim() ? { location: input.location.trim().slice(0, 160) } : {}),
		...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 2000) } : {}),
		reminderDays: clampExamReminderDays(input.reminderDays),
		createdAt: now,
		updatedAt: now,
	};

	const current = readExamsFileStrict(dataDir);
	current.exams.push(record);
	writeExamsFile(current, dataDir);
	const tombstones = readExamTombstones(dataDir);
	if (record.id in tombstones) {
		delete tombstones[record.id];
		writeExamTombstones(tombstones, dataDir);
	}
	return record;
}

export function updateExam(
	id: string,
	patch: {
		title?: string;
		date?: string;
		time?: string | null;
		courseId?: string | null;
		courseName?: string | null;
		location?: string | null;
		notes?: string | null;
		reminderDays?: number;
	},
	dataDir = PATHS.data,
): ExamRecord | null {
	const current = readExamsFileStrict(dataDir);
	const idx = current.exams.findIndex((e) => e.id === id);
	if (idx < 0) return null;
	const existing = current.exams[idx]!;

	const title = patch.title !== undefined ? patch.title.trim().slice(0, 200) : existing.title;
	if (!title) throw new Error("考试名称不能为空");

	const date = patch.date !== undefined ? patch.date.trim() : existing.date;
	if (!isValidExamDate(date)) throw new Error("考试日期格式无效（应为 YYYY-MM-DD）");

	let time = existing.time;
	if (patch.time !== undefined) {
		const cleanTime = patch.time?.trim() || undefined;
		if (cleanTime !== undefined && !isValidExamTime(cleanTime)) {
			throw new Error("考试时间格式无效（应为 HH:MM）");
		}
		time = cleanTime;
	}

	const courseId = patch.courseId !== undefined ? (patch.courseId || null) : existing.courseId;
	const courseName = patch.courseName !== undefined
		? (patch.courseName?.trim().slice(0, 120) || undefined)
		: existing.courseName;
	const location = patch.location !== undefined
		? (patch.location?.trim().slice(0, 160) || undefined)
		: existing.location;
	const notes = patch.notes !== undefined
		? (patch.notes?.trim().slice(0, 2000) || undefined)
		: existing.notes;
	const reminderDays = patch.reminderDays !== undefined
		? clampExamReminderDays(patch.reminderDays)
		: existing.reminderDays;

	const updated: ExamRecord = {
		id: existing.id,
		title,
		date,
		...(time !== undefined ? { time } : {}),
		...(courseId !== undefined ? { courseId } : {}),
		...(courseName !== undefined ? { courseName } : {}),
		...(location !== undefined ? { location } : {}),
		...(notes !== undefined ? { notes } : {}),
		reminderDays,
		createdAt: existing.createdAt,
		updatedAt: new Date().toISOString(),
	};

	current.exams[idx] = updated;
	writeExamsFile(current, dataDir);
	return updated;
}

export function deleteExam(id: string, dataDir = PATHS.data): boolean {
	const current = readExamsFileStrict(dataDir);
	const next = current.exams.filter((e) => e.id !== id);
	if (next.length === current.exams.length) return false;
	writeExamsFile({ version: CURRENT_EXAMS_VERSION, exams: next }, dataDir);
	const tombstones = readExamTombstones(dataDir);
	tombstones[id] = new Date().toISOString();
	writeExamTombstones(tombstones, dataDir);
	return true;
}

export function upsertSyncedExam(
	record: ExamRecord,
	dataDir = PATHS.data,
): { applied: boolean; record: ExamRecord } {
	const current = readExamsFileStrict(dataDir);
	const idx = current.exams.findIndex((e) => e.id === record.id);
	if (idx >= 0) {
		const existing = current.exams[idx]!;
		if (existing.updatedAt >= record.updatedAt) {
			return { applied: false, record: existing };
		}
		current.exams[idx] = { ...record };
	} else {
		current.exams.push({ ...record });
	}
	writeExamsFile(current, dataDir);
	const tombstones = readExamTombstones(dataDir);
	if (record.id in tombstones) {
		delete tombstones[record.id];
		writeExamTombstones(tombstones, dataDir);
	}
	return { applied: true, record };
}
