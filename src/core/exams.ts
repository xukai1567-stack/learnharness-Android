/**
 * Pure Exam Countdown & Calendar domain types, validation, and date helpers.
 * Browser-safe: zero Node.js or IO imports.
 */

export const CURRENT_EXAMS_VERSION = 1 as const;
export const DEFAULT_EXAM_REMINDER_DAYS = 3;

export interface ExamRecord {
	id: string;
	title: string;
	/** Local calendar date: YYYY-MM-DD. */
	date: string;
	/** Optional 24-hour time: HH:MM. */
	time?: string;
	/** Optional linked Course Library course ID. */
	courseId?: string | null;
	/** Snapshot of linked course name for display even if course is renamed/deleted. */
	courseName?: string;
	/** Optional location / room. */
	location?: string;
	/** Optional notes / scope. */
	notes?: string;
	/** Pre-exam reminder lead days (0–90, default 3; 0 = day-of only). */
	reminderDays: number;
	createdAt: string;
	updatedAt: string;
}

export interface ExamsFile {
	version: 1;
	exams: ExamRecord[];
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?:-([01]\d|2[0-3]):([0-5]\d))?$/;

export function isValidExamDate(date: string): boolean {
	const m = DATE_RE.exec(date);
	if (!m) return false;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
	const dt = new Date(Date.UTC(y, mo - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function isValidExamTime(time: string): boolean {
	return TIME_RE.test(time);
}

export function splitExamTimeRange(time?: string): { start: string; end: string } {
	if (!time) return { start: "", end: "" };
	const m = TIME_RE.exec(time.trim());
	if (!m) return { start: "", end: "" };
	const start = `${m[1]}:${m[2]}`;
	const end = m[3] && m[4] ? `${m[3]}:${m[4]}` : "";
	return { start, end };
}

export function formatExamTimeRange(start: string, end: string): string {
	const s = start.trim();
	const e = end.trim();
	if (!s) return "";
	return e ? `${s}-${e}` : s;
}

export function clampExamReminderDays(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_EXAM_REMINDER_DAYS;
	return Math.min(90, Math.max(0, Math.floor(value)));
}

export function sanitizeExamRecord(raw: unknown): ExamRecord | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.id !== "string" || !/^[A-Za-z0-9_-]{3,64}$/.test(rec.id)) return null;
	if (typeof rec.title !== "string" || !rec.title.trim()) return null;
	if (typeof rec.date !== "string" || !isValidExamDate(rec.date)) return null;
	if (typeof rec.createdAt !== "string" || !Number.isFinite(Date.parse(rec.createdAt))) return null;
	if (typeof rec.updatedAt !== "string" || !Number.isFinite(Date.parse(rec.updatedAt))) return null;

	const time = typeof rec.time === "string" && isValidExamTime(rec.time.trim())
		? rec.time.trim()
		: undefined;
	const courseId = typeof rec.courseId === "string" && rec.courseId.trim()
		? rec.courseId.trim()
		: rec.courseId === null
			? null
			: undefined;
	const courseName = typeof rec.courseName === "string" && rec.courseName.trim()
		? rec.courseName.trim().slice(0, 120)
		: undefined;
	const location = typeof rec.location === "string" && rec.location.trim()
		? rec.location.trim().slice(0, 160)
		: undefined;
	const notes = typeof rec.notes === "string" && rec.notes.trim()
		? rec.notes.trim().slice(0, 2000)
		: undefined;

	return {
		id: rec.id,
		title: rec.title.trim().slice(0, 200),
		date: rec.date,
		...(time !== undefined ? { time } : {}),
		...(courseId !== undefined ? { courseId } : {}),
		...(courseName !== undefined ? { courseName } : {}),
		...(location !== undefined ? { location } : {}),
		...(notes !== undefined ? { notes } : {}),
		reminderDays: clampExamReminderDays(rec.reminderDays),
		createdAt: rec.createdAt,
		updatedAt: rec.updatedAt,
	};
}

export function parseExamsFile(raw: unknown): ExamsFile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Invalid exams.json structure");
	}
	const rec = raw as Record<string, unknown>;
	if (typeof rec.version !== "number" || !Number.isInteger(rec.version) || rec.version < 1) {
		throw new Error("Invalid exams.json version");
	}
	if (rec.version > CURRENT_EXAMS_VERSION) {
		throw new Error("This backup uses a newer exams format. Update LearnHarness before restoring it.");
	}
	if (!Array.isArray(rec.exams)) {
		throw new Error("Invalid exams.json exams array");
	}
	const exams: ExamRecord[] = [];
	const seen = new Set<string>();
	for (const item of rec.exams) {
		const clean = sanitizeExamRecord(item);
		if (!clean || seen.has(clean.id)) {
			throw new Error("Invalid or duplicate exam record");
		}
		seen.add(clean.id);
		exams.push(clean);
	}
	return { version: CURRENT_EXAMS_VERSION, exams };
}

/** Return local calendar date YYYY-MM-DD. */
export function formatLocalDate(now = new Date()): string {
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	const d = String(now.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

function toUtcDayNumber(dateStr: string): number {
	const m = DATE_RE.exec(dateStr);
	if (!m) throw new Error(`Invalid exam date: ${dateStr}`);
	return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

/** Integer calendar days between `todayStr` and `examDate` (0 = today, 1 = tomorrow, <0 = past). */
export function daysUntilExam(examDate: string, todayStr = formatLocalDate()): number {
	return toUtcDayNumber(examDate) - toUtcDayNumber(todayStr);
}

export function sortExamsChronologically(exams: readonly ExamRecord[]): ExamRecord[] {
	return [...exams].sort((a, b) => {
		if (a.date !== b.date) return a.date.localeCompare(b.date);
		const ta = a.time ?? "99:99";
		const tb = b.time ?? "99:99";
		if (ta !== tb) return ta.localeCompare(tb);
		return a.title.localeCompare(b.title, "zh-CN");
	});
}

export interface NextUpcomingExamResult {
	exam: ExamRecord;
	daysLeft: number;
	inProgress?: boolean;
}

function hhmmToMinutes(hhmm: string): number {
	const [h, m] = hhmm.split(":").map(Number);
	return h! * 60 + m!;
}

export function findNextUpcomingExam(
	exams: readonly ExamRecord[],
	todayOrNow: string | Date = formatLocalDate(),
): NextUpcomingExamResult | null {
	const todayStr = todayOrNow instanceof Date ? formatLocalDate(todayOrNow) : todayOrNow;
	const nowMinutes = todayOrNow instanceof Date ? todayOrNow.getHours() * 60 + todayOrNow.getMinutes() : null;

	for (const exam of sortExamsChronologically(exams)) {
		const daysLeft = daysUntilExam(exam.date, todayStr);
		if (daysLeft < 0) continue;

		if (daysLeft === 0 && nowMinutes !== null) {
			const { start, end } = splitExamTimeRange(exam.time);
			if (start && end) {
				const startMin = hhmmToMinutes(start);
				const endMin = hhmmToMinutes(end);
				if (nowMinutes > endMin) continue;
				if (nowMinutes >= startMin && nowMinutes <= endMin) {
					return { exam, daysLeft, inProgress: true };
				}
			}
		}

		return { exam, daysLeft };
	}
	return null;
}

export function findActiveExamReminders(
	exams: readonly ExamRecord[],
	todayStr = formatLocalDate(),
): Array<{ exam: ExamRecord; daysLeft: number }> {
	const out: Array<{ exam: ExamRecord; daysLeft: number }> = [];
	for (const exam of sortExamsChronologically(exams)) {
		const daysLeft = daysUntilExam(exam.date, todayStr);
		if (daysLeft >= 0 && daysLeft <= exam.reminderDays) {
			out.push({ exam, daysLeft });
		}
	}
	return out;
}

export interface CalendarGridCell {
	date: string;
	day: number;
	inMonth: boolean;
}

/** Build a 42-cell (6x7) Monday-first monthly calendar grid for `year` and 0-based `monthIndex0`. */
export function buildMonthCalendarGrid(year: number, monthIndex0: number): CalendarGridCell[] {
	const firstDay = new Date(Date.UTC(year, monthIndex0, 1));
	const mondayOffset = (firstDay.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
	const cells: CalendarGridCell[] = [];
	for (let i = 0; i < 42; i++) {
		const dt = new Date(Date.UTC(year, monthIndex0, 1 - mondayOffset + i));
		const y = dt.getUTCFullYear();
		const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
		const d = String(dt.getUTCDate()).padStart(2, "0");
		cells.push({
			date: `${y}-${m}-${d}`,
			day: dt.getUTCDate(),
			inMonth: dt.getUTCFullYear() === year && dt.getUTCMonth() === monthIndex0,
		});
	}
	return cells;
}

export interface ExtractedExamDraft {
	title: string;
	date: string;
	time?: string;
	location?: string;
	notes?: string;
	courseId?: string | null;
	courseName?: string;
}

function normalizeExamDate(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw.trim());
	if (!m) return "";
	const candidate = `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
	return isValidExamDate(candidate) ? candidate : "";
}

function normalizeExamTime(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const rangeMatch = /^(\d{1,2}):(\d{2})\s*(?:-|~|～|—|–|至|到)\s*(\d{1,2}):(\d{2})/.exec(raw.trim());
	if (rangeMatch) {
		const sh = Number(rangeMatch[1]);
		const sm = Number(rangeMatch[2]);
		const eh = Number(rangeMatch[3]);
		const em = Number(rangeMatch[4]);
		if (sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59 && eh >= 0 && eh <= 23 && em >= 0 && em <= 59) {
			return `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}-${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
		}
	}
	const m = /^(\d{1,2}):(\d{2})/.exec(raw.trim());
	if (!m) return "";
	const hh = Number(m[1]);
	const mm = Number(m[2]);
	if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return "";
	return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function matchCourseForExam(
	hint: string,
	title: string,
	courses: ReadonlyArray<{ id: string; name: string }>,
): { id: string; name: string } | null {
	if (courses.length === 0) return null;
	const cleanHint = hint.trim().toLowerCase();
	const cleanTitle = title.trim().toLowerCase();

	if (cleanHint) {
		const exact = courses.find((c) => c.name.trim().toLowerCase() === cleanHint);
		if (exact) return exact;
	}
	for (const c of courses) {
		const cn = c.name.trim().toLowerCase();
		if (cn.length >= 2 && (cleanHint.includes(cn) || cleanTitle.includes(cn))) {
			return c;
		}
	}
	return null;
}

export function examDedupKey(title: string, date: string, time?: string): string {
	const normTitle = title.replace(/\s+/g, " ").trim().toLowerCase();
	const normDate = date.trim();
	const normTime = normalizeExamTime(time ?? "");
	return `${normTitle}::${normDate}::${normTime}`;
}

export function parseExtractedExamsJson(
	rawText: string,
	courses: ReadonlyArray<{ id: string; name: string }> = [],
): ExtractedExamDraft[] {
	if (typeof rawText !== "string" || !rawText.trim()) return [];
	let cleaned = rawText.trim();
	const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i.exec(cleaned);
	if (fenceMatch) {
		cleaned = fenceMatch[1]!.trim();
	} else {
		const objStart = cleaned.indexOf("{");
		const arrStart = cleaned.indexOf("[");
		if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
			const arrEnd = cleaned.lastIndexOf("]");
			if (arrEnd > arrStart) cleaned = cleaned.slice(arrStart, arrEnd + 1);
		} else if (objStart >= 0) {
			const objEnd = cleaned.lastIndexOf("}");
			if (objEnd > objStart) cleaned = cleaned.slice(objStart, objEnd + 1);
		}
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		return [];
	}

	const rawList: unknown[] = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { exams?: unknown }).exams)
			? (parsed as { exams: unknown[] }).exams
			: [];

	const seen = new Set<string>();
	const out: ExtractedExamDraft[] = [];

	for (const item of rawList) {
		if (!item || typeof item !== "object") continue;
		const rec = item as {
			title?: unknown;
			name?: unknown;
			date?: unknown;
			time?: unknown;
			location?: unknown;
			notes?: unknown;
			course?: unknown;
		};
		const rawTitle = typeof rec.title === "string" ? rec.title : typeof rec.name === "string" ? rec.name : "";
		const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 120);
		if (!title) continue;

		const date = normalizeExamDate(rec.date);
		const time = normalizeExamTime(rec.time);
		const dedupKey = examDedupKey(title, date, time);
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		const location = typeof rec.location === "string" ? rec.location.replace(/\s+/g, " ").trim().slice(0, 120) : "";
		const notes = typeof rec.notes === "string" ? rec.notes.replace(/\s+/g, " ").trim().slice(0, 300) : "";
		const courseHint = typeof rec.course === "string" ? rec.course : "";
		const matched = matchCourseForExam(courseHint, title, courses);

		out.push({
			title,
			date,
			...(time ? { time } : {}),
			...(location ? { location } : {}),
			...(notes ? { notes } : {}),
			courseId: matched ? matched.id : null,
			...(matched ? { courseName: matched.name } : {}),
		});
		if (out.length >= 60) break;
	}

	return out;
}
