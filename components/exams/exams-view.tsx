"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
	BellRingIcon,
	BookOpenIcon,
	CalendarDaysIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ClockIcon,
	ImageIcon,
	Loader2Icon,
	MapPinIcon,
	PencilIcon,
	PlusIcon,
	SparklesIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import {
	buildMonthCalendarGrid,
	daysUntilExam,
	findActiveExamReminders,
	findNextUpcomingExam,
	formatExamTimeRange,
	formatLocalDate,
	isValidExamDate,
	splitExamTimeRange,
	type ExamRecord,
	type LibraryCourse,
} from "@/src/core";
import { SidebarToggle } from "@/components/sidebar";
import { ExamImportModal } from "@/components/exams/exam-import-modal";
import { Button } from "@/components/ui/button";
import { NotionIconBadge, getCourseNotionIcon } from "@/components/ui/notion-icons";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
const REMINDER_OPTIONS = [
	{ value: 0, label: "仅当天提醒" },
	{ value: 1, label: "提前 1 天" },
	{ value: 3, label: "提前 3 天（默认）" },
	{ value: 7, label: "提前 7 天" },
	{ value: 14, label: "提前 14 天" },
	{ value: 30, label: "提前 30 天" },
] as const;

function countdownBadge(daysLeft: number): { text: string; cls: string } {
	if (daysLeft < 0) return { text: `已结束 ${Math.abs(daysLeft)} 天`, cls: "bg-muted text-muted-foreground" };
	if (daysLeft === 0) return { text: "今天开考", cls: "bg-destructive/15 text-destructive font-medium" };
	if (daysLeft === 1) return { text: "明天开考", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium" };
	return { text: `还有 ${daysLeft} 天`, cls: "bg-accent text-foreground" };
}

function buildExamReviewPrompt(exam: ExamRecord, daysLeft: number): string {
	const when = daysLeft === 0 ? "今天开考" : daysLeft === 1 ? "明天开考" : `距离开考还有 ${daysLeft} 天`;
	const parts = [
		`请帮我制定并开始「${exam.title}」的考前复习（${exam.date}${exam.time ? ` ${exam.time}` : ""}，${when}）。`,
	];
	if (exam.courseName) {
		parts.push(`关联课程为「${exam.courseName}」，请优先结合课程资料库中该课程的教材、章节与重点笔记来带我梳理。`);
	}
	if (exam.notes) {
		parts.push(`复习范围与备注：${exam.notes}`);
	}
	return parts.join("\n");
}

function readClientReviewHistory(): {
	readingPositions?: Record<string, { updatedAt?: number; pageNo?: number; chapterIndex?: number; chapterIdx?: number; courseId?: string | null }>;
	lpVisits?: Array<{ pathId: string; nodeId?: string; docId?: string; courseId?: string | null; visitedAt: number }>;
} {
	const result: {
		readingPositions?: Record<string, { updatedAt?: number; pageNo?: number; chapterIndex?: number; chapterIdx?: number; courseId?: string | null }>;
		lpVisits?: Array<{ pathId: string; nodeId?: string; docId?: string; courseId?: string | null; visitedAt: number }>;
	} = {};
	if (typeof window === "undefined") return result;

	try {
		const rawPos = localStorage.getItem("lh:library:reading-pos");
		if (rawPos) {
			const parsed = JSON.parse(rawPos) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				result.readingPositions = parsed as Record<
					string,
					{ updatedAt?: number; pageNo?: number; chapterIndex?: number; chapterIdx?: number; courseId?: string | null }
				>;
			}
		}
	} catch {
		// Ignore malformed localStorage.
	}

	try {
		const rawVisits = localStorage.getItem("lh:library:lp-visit-history");
		if (rawVisits) {
			const parsed = JSON.parse(rawVisits) as unknown;
			if (Array.isArray(parsed)) {
				result.lpVisits = parsed as Array<{
					pathId: string;
					nodeId?: string;
					docId?: string;
					courseId?: string | null;
					visitedAt: number;
				}>;
			}
		}
	} catch {
		// Ignore malformed localStorage.
	}

	return result;
}

async function fetchExamReviewTarget(examIdOrNext: string): Promise<{ target?: { url?: string; source?: string; label?: string } }> {
	const endpoint = `/api/exams/${encodeURIComponent(examIdOrNext)}/review-target`;
	const clientHistory = readClientReviewHistory();
	try {
		const postRes = await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientHistory }),
			cache: "no-store",
		});
		if (postRes.ok) {
			return (await postRes.json()) as { target?: { url?: string; source?: string; label?: string } };
		}
	} catch {
		// Fall through to GET fallback.
	}
	const getRes = await fetch(endpoint, { cache: "no-store" });
	if (!getRes.ok) throw new Error("Failed to resolve review target");
	return (await getRes.json()) as { target?: { url?: string; source?: string; label?: string } };
}

export function ExamsView() {
	const router = useRouter();
	const today = useMemo(() => formatLocalDate(), []);
	const [exams, setExams] = useState<ExamRecord[]>([]);
	const [courses, setCourses] = useState<LibraryCourse[]>([]);
	const [loading, setLoading] = useState(true);
	const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

	const [selectedDate, setSelectedDate] = useState<string>(today);
	const [viewYear, setViewYear] = useState<number>(() => Number(today.slice(0, 4)));
	const [viewMonth0, setViewMonth0] = useState<number>(() => Number(today.slice(5, 7)) - 1);

	const [formOpen, setFormOpen] = useState(false);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [formTitle, setFormTitle] = useState("");
	const [formDate, setFormDate] = useState(today);
	const [formStartTime, setFormStartTime] = useState("");
	const [formEndTime, setFormEndTime] = useState("");
	const [formCourseId, setFormCourseId] = useState<string>("");
	const [formReminderDays, setFormReminderDays] = useState<number>(3);
	const [formLocation, setFormLocation] = useState("");
	const [formNotes, setFormNotes] = useState("");
	const [saving, setSaving] = useState(false);
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	const [importOpen, setImportOpen] = useState(false);
	const [reviewingExamId, setReviewingExamId] = useState<string | null>(null);
	const [redirectingReview, setRedirectingReview] = useState(false);

	const loadExams = useCallback(async () => {
		try {
			const res = await fetch("/api/exams", { cache: "no-store" });
			if (!res.ok) throw new Error("加载考试列表失败");
			const data = (await res.json()) as { exams: ExamRecord[]; courses: LibraryCourse[] };
			setExams(data.exams);
			setCourses(data.courses);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "加载考试列表失败" });
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadExams();
	}, [loadExams]);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const qs = new URLSearchParams(window.location.search);
		const d = qs.get("date")?.trim();
		if (d && isValidExamDate(d)) {
			setSelectedDate(d);
			setViewYear(Number(d.slice(0, 4)));
			setViewMonth0(Number(d.slice(5, 7)) - 1);
		}
	}, []);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const qs = new URLSearchParams(window.location.search);
		const reviewParam = qs.get("review")?.trim();
		if (!reviewParam) return;
		let cancelled = false;
		setRedirectingReview(true);
		setNotice({ kind: "ok", text: "正在为你定位考前复习进度…" });
		void (async () => {
			try {
				const data = await fetchExamReviewTarget(reviewParam);
				if (cancelled) return;
				const url =
					typeof data.target?.url === "string" &&
					data.target.url.startsWith("/") &&
					!data.target.url.startsWith("//")
						? data.target.url
						: "/exams";
				if (url === "/exams") {
					setRedirectingReview(false);
					setNotice(null);
				}
				router.replace(url);
			} catch {
				if (cancelled) return;
				setRedirectingReview(false);
				setNotice({ kind: "err", text: "未能定位复习入口，已返回考试日程" });
				router.replace("/exams");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [router]);

	const handleStartReview = useCallback(async (exam: ExamRecord, daysLeft: number) => {
		const fallbackUrl = `/?topic=${encodeURIComponent(buildExamReviewPrompt(exam, daysLeft))}`;
		setReviewingExamId(exam.id);
		try {
			const data = await fetchExamReviewTarget(exam.id);
			const url =
				typeof data.target?.url === "string" &&
				data.target.url.startsWith("/") &&
				!data.target.url.startsWith("//")
					? data.target.url
					: fallbackUrl;
			router.push(url);
		} catch {
			router.push(fallbackUrl);
		} finally {
			setReviewingExamId((prev) => (prev === exam.id ? null : prev));
		}
	}, [router]);

	useEffect(() => {
		if (!formOpen) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !saving) setFormOpen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [formOpen, saving]);

	const nextExam = useMemo(() => findNextUpcomingExam(exams, today), [exams, today]);
	const activeReminders = useMemo(() => findActiveExamReminders(exams, today), [exams, today]);
	const grid = useMemo(() => buildMonthCalendarGrid(viewYear, viewMonth0), [viewYear, viewMonth0]);

	const examsByDate = useMemo(() => {
		const map = new Map<string, ExamRecord[]>();
		for (const ex of exams) {
			const list = map.get(ex.date) ?? [];
			list.push(ex);
			map.set(ex.date, list);
		}
		return map;
	}, [exams]);

	const selectedDayExams = useMemo(() => examsByDate.get(selectedDate) ?? [], [examsByDate, selectedDate]);
	const upcomingExams = useMemo(
		() => exams.filter((e) => daysUntilExam(e.date, today) >= 0),
		[exams, today],
	);

	const shiftMonth = (delta: number) => {
		const dt = new Date(Date.UTC(viewYear, viewMonth0 + delta, 1));
		setViewYear(dt.getUTCFullYear());
		setViewMonth0(dt.getUTCMonth());
	};

	const jumpToDate = (dateStr: string) => {
		setSelectedDate(dateStr);
		setViewYear(Number(dateStr.slice(0, 4)));
		setViewMonth0(Number(dateStr.slice(5, 7)) - 1);
	};

	const openCreateForm = (date = selectedDate) => {
		setConfirmDeleteId(null);
		setEditingId(null);
		setFormTitle("");
		setFormDate(date);
		setFormStartTime("");
		setFormEndTime("");
		setFormCourseId("");
		setFormReminderDays(3);
		setFormLocation("");
		setFormNotes("");
		setFormOpen(true);
	};

	const openEditForm = (exam: ExamRecord) => {
		setConfirmDeleteId(null);
		setEditingId(exam.id);
		setFormTitle(exam.title);
		setFormDate(exam.date);
		const parsedTime = splitExamTimeRange(exam.time);
		setFormStartTime(parsedTime.start);
		setFormEndTime(parsedTime.end);
		setFormCourseId(exam.courseId ?? "");
		setFormReminderDays(exam.reminderDays);
		setFormLocation(exam.location ?? "");
		setFormNotes(exam.notes ?? "");
		setFormOpen(true);
	};

	const handleSubmitForm = async () => {
		if (!formTitle.trim()) {
			setNotice({ kind: "err", text: "请输入考试名称" });
			return;
		}
		if (formStartTime && formEndTime && formEndTime <= formStartTime) {
			setNotice({ kind: "err", text: "结束时间必须晚于开始时间" });
			return;
		}
		setSaving(true);
		setNotice(null);
		try {
			const payload = {
				title: formTitle.trim(),
				date: formDate.trim(),
				time: formatExamTimeRange(formStartTime, formEndTime) || null,
				courseId: formCourseId || null,
				reminderDays: formReminderDays,
				location: formLocation.trim() || null,
				notes: formNotes.trim() || null,
			};
			const res = await fetch(
				editingId ? `/api/exams/${encodeURIComponent(editingId)}` : "/api/exams",
				{
					method: editingId ? "PATCH" : "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
				},
			);
			const data = (await res.json()) as { exam?: ExamRecord; error?: string };
			if (!res.ok) throw new Error(data.error || "保存失败");
			setFormOpen(false);
			if (data.exam) jumpToDate(data.exam.date);
			setNotice({ kind: "ok", text: editingId ? "考试信息已更新" : "已添加考试日程" });
			await loadExams();
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "保存失败" });
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (exam: ExamRecord) => {
		try {
			const res = await fetch(`/api/exams/${encodeURIComponent(exam.id)}`, { method: "DELETE" });
			if (!res.ok) throw new Error("删除失败");
			setConfirmDeleteId(null);
			setNotice({ kind: "ok", text: `已删除「${exam.title}」` });
			await loadExams();
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "删除失败" });
		}
	};

	return (
		<div className="flex h-dvh min-w-0 flex-col bg-background text-foreground">
			{/* Top Header */}
			<header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5 sm:px-4">
				<div className="flex min-w-0 items-center gap-2">
					<SidebarToggle />
					<CalendarDaysIcon className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
					<h1 className="truncate text-sm font-semibold">考试日程</h1>
					{nextExam && (
						<span
							className={cn(
								"hidden max-w-[260px] items-center gap-1 truncate rounded-full px-2 py-0.5 text-[11px] sm:inline-flex",
								countdownBadge(nextExam.daysLeft).cls,
							)}
						>
							<span className="shrink-0">最近：</span>
							<span data-lhzh-skip="" className="truncate">
								{nextExam.exam.title}
							</span>
							<span className="shrink-0">· {countdownBadge(nextExam.daysLeft).text}</span>
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setImportOpen(true)}
						className="h-8 px-2.5 text-xs"
					>
						<SparklesIcon className="mr-1 size-3.5" /> 识图导入
					</Button>
					<Button
						type="button"
						size="sm"
						onClick={() => openCreateForm(selectedDate)}
						className="h-8 px-2.5 text-xs"
					>
						<PlusIcon className="mr-1 size-3.5" /> 添加考试
					</Button>
				</div>
			</header>

			{notice && (
				<div
					role="status"
					className={cn(
						"flex items-center justify-between gap-2 border-b px-4 py-2 text-xs",
						notice.kind === "ok"
							? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
							: "border-destructive/40 bg-destructive/10 text-destructive",
					)}
				>
					<span className="inline-flex items-center gap-1.5">
						{redirectingReview && <Loader2Icon className="size-3.5 animate-spin" />}
						{notice.text}
					</span>
					<button type="button" onClick={() => setNotice(null)} className="opacity-70 hover:opacity-100">
						<XIcon className="size-3.5" />
					</button>
				</div>
			)}

			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
				{/* Left: Monthly Calendar + Active Pre-Exam Reminders */}
				<section className="flex flex-col gap-4 border-b border-border p-4 md:w-[54%] md:overflow-y-auto md:border-b-0 md:border-r">
					{activeReminders.length > 0 && (
						<div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
							<div className="mb-1.5 flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-200">
								<BellRingIcon className="size-3.5 shrink-0" />
								<span>考前提醒（{activeReminders.length} 场即将开考）</span>
							</div>
							<div className="space-y-1.5">
								{activeReminders.map(({ exam, daysLeft }) => (
									<div key={exam.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-background/80 px-2.5 py-1.5">
										<button
											type="button"
											onClick={() => jumpToDate(exam.date)}
											className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline"
										>
											<span data-lhzh-skip="" className="truncate font-medium text-foreground">{exam.title}</span>
											{exam.courseName && (
												<span data-lhzh-skip="" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
													{exam.courseName}
												</span>
											)}
										</button>
										<span className="shrink-0 font-mono text-[11px] text-amber-700 dark:text-amber-300">
											{exam.date} · {countdownBadge(daysLeft).text}
										</span>
									</div>
								))}
							</div>
						</div>
					)}

					<div className="rounded-lg border border-border bg-card p-3">
						<div className="mb-3 flex items-center justify-between">
							<div className="text-sm font-semibold">
								{viewYear} 年 {viewMonth0 + 1} 月
							</div>
							<div className="flex items-center gap-1">
								<Button type="button" size="sm" variant="ghost" onClick={() => shiftMonth(-1)} aria-label="上个月" className="h-7 w-7 p-0">
									<ChevronLeftIcon className="size-4" />
								</Button>
								<Button type="button" size="sm" variant="outline" onClick={() => jumpToDate(today)} className="h-7 px-2 text-xs">
									今天
								</Button>
								<Button type="button" size="sm" variant="ghost" onClick={() => shiftMonth(1)} aria-label="下个月" className="h-7 w-7 p-0">
									<ChevronRightIcon className="size-4" />
								</Button>
							</div>
						</div>

						<div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-muted-foreground">
							{WEEKDAYS.map((w) => (
								<div key={w} className="py-1">{w}</div>
							))}
						</div>

						<div className="mt-1 grid grid-cols-7 gap-1">
							{grid.map((cell) => {
								const dayExams = examsByDate.get(cell.date) ?? [];
								const isSelected = cell.date === selectedDate;
								const isToday = cell.date === today;
								return (
									<button
										key={cell.date}
										type="button"
										onClick={() => setSelectedDate(cell.date)}
										className={cn(
											"flex min-h-11 flex-col items-start justify-between rounded-md border p-1 text-left transition-colors sm:min-h-14 sm:p-1.5",
											isSelected
												? "border-foreground bg-accent/70"
												: "border-transparent hover:border-border hover:bg-accent/40",
											!cell.inMonth && "opacity-40",
										)}
									>
										<span
											className={cn(
												"inline-flex size-5 items-center justify-center rounded-full text-[11px]",
												isToday ? "bg-foreground font-semibold text-background" : "text-foreground",
											)}
										>
											{cell.day}
										</span>
										{dayExams.length > 0 && (
											<>
												<div className="mt-1 flex w-full items-center gap-0.5 sm:hidden">
													{dayExams.slice(0, 3).map((ex) => {
														const dLeft = daysUntilExam(ex.date, today);
														const inReminder = dLeft >= 0 && dLeft <= ex.reminderDays;
														return (
															<span
																key={ex.id}
																className={cn(
																	"size-1.5 rounded-full",
																	inReminder ? "bg-amber-500" : "bg-foreground/70",
																)}
															/>
														);
													})}
													{dayExams.length > 3 && (
														<span className="text-[9px] leading-none text-muted-foreground">+{dayExams.length - 3}</span>
													)}
												</div>
												<div className="mt-1 hidden w-full flex-col gap-0.5 sm:flex">
													<span data-lhzh-skip="" className="truncate rounded bg-primary/15 px-1 text-[10px] font-medium text-foreground">
														{dayExams[0]!.title}
													</span>
													{dayExams.length > 1 && (
														<span className="px-0.5 text-[9px] text-muted-foreground">+{dayExams.length - 1}</span>
													)}
												</div>
											</>
										)}
									</button>
								);
							})}
						</div>
					</div>
				</section>

				{/* Right: Selected Day Exam List + All Upcoming Exams */}
				<section className="flex flex-1 flex-col gap-4 p-4 md:overflow-y-auto">
					<div className="flex items-center justify-between">
						<div>
							<h2 className="text-sm font-semibold">{selectedDate} 考试安排</h2>
							<p className="text-[11px] text-muted-foreground">
								{selectedDayExams.length > 0 ? `共 ${selectedDayExams.length} 场考试` : "当天暂无考试安排"}
							</p>
						</div>
						<Button type="button" size="sm" variant="outline" onClick={() => openCreateForm(selectedDate)} className="h-7 text-xs">
							<PlusIcon className="mr-1 size-3" /> 在这天添加
						</Button>
					</div>

					{loading ? (
						<p className="py-6 text-xs text-muted-foreground">正在加载考试日程…</p>
					) : selectedDayExams.length > 0 ? (
						<div className="space-y-3">
							{selectedDayExams.map((exam) => {
								const dLeft = daysUntilExam(exam.date, today);
								const badge = countdownBadge(dLeft);
								const courseSpec = getCourseNotionIcon(exam.courseName || exam.title);
								const CourseIcon = courseSpec.icon;
								return (
									<div key={exam.id} className="rounded-lg border border-border bg-card p-3.5 text-xs">
										{/* Title + Countdown Badge */}
										<div className="flex items-start justify-between gap-2">
											<div className="flex min-w-0 flex-1 items-center gap-2">
												<NotionIconBadge icon={courseSpec.icon} tone={courseSpec.tone} size="sm" strokeWidth={1.5} />
												<h3 data-lhzh-skip="" className="min-w-0 flex-1 break-words text-sm font-semibold leading-snug text-foreground">
													{exam.title}
												</h3>
											</div>
											<span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px]", badge.cls)}>
												{badge.text}
											</span>
										</div>

										{/* Subtle Metadata Row */}
										<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
											<span className="inline-flex items-center gap-1 font-mono">
												<CalendarDaysIcon className="size-3 shrink-0" />
												{exam.date}
											</span>
											{exam.time && (
												<span className="inline-flex items-center gap-1 font-mono">
													<ClockIcon className="size-3 shrink-0" />
													{exam.time}
												</span>
											)}
											{exam.location && (
												<span data-lhzh-skip="" className="inline-flex items-center gap-1">
													<MapPinIcon className="size-3 shrink-0" />
													{exam.location}
												</span>
											)}
											{exam.courseName && (
												<button
													type="button"
													onClick={() => router.push(exam.courseId ? `/library?courseId=${encodeURIComponent(exam.courseId)}` : "/library")}
													className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground hover:underline"
												>
													<CourseIcon className="size-3 shrink-0" strokeWidth={1.5} />
													<span data-lhzh-skip="">{exam.courseName}</span>
												</button>
											)}
											<span className="inline-flex items-center gap-1">
												<BellRingIcon className="size-3 shrink-0" />
												提前 {exam.reminderDays} 天
											</span>
										</div>

										{exam.notes && (
											<p data-lhzh-skip="" className="mt-2.5 whitespace-pre-wrap rounded-md bg-muted/40 px-2.5 py-2 text-[11px] leading-relaxed text-foreground/85">
												{exam.notes}
											</p>
										)}

										{/* Compact Well-Spaced Action Bar */}
										<div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
											<div className="flex items-center gap-1.5">
												{dLeft >= 0 && (
													<button
														type="button"
														disabled={reviewingExamId === exam.id}
														onClick={() => void handleStartReview(exam, dLeft)}
														className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-60"
													>
														{reviewingExamId === exam.id ? (
															<Loader2Icon className="size-3 animate-spin" />
														) : (
															<SparklesIcon className="size-3" />
														)}
														考前复习
													</button>
												)}
												{exam.courseId && (
													<button
														type="button"
														onClick={() =>
															router.push(
																`/library/study?courseId=${encodeURIComponent(exam.courseId!)}&examId=${encodeURIComponent(exam.id)}`,
															)
														}
														className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-border bg-background px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
													>
														<ImageIcon className="size-3" />
														按题看图学
													</button>
												)}
											</div>

											<div className="ml-auto flex shrink-0 items-center gap-1">
												{confirmDeleteId === exam.id ? (
													<>
														<Button
															type="button"
															size="sm"
															variant="destructive"
															onClick={() => void handleDelete(exam)}
															className="h-7 whitespace-nowrap px-2 text-[11px]"
														>
															确认删除
														</Button>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															onClick={() => setConfirmDeleteId(null)}
															className="h-7 whitespace-nowrap px-2 text-[11px]"
														>
															取消
														</Button>
													</>
												) : (
													<>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															onClick={() => openEditForm(exam)}
															title="编辑考试"
															aria-label="编辑考试"
															className="h-7 gap-1 whitespace-nowrap px-2 text-[11px] text-muted-foreground hover:text-foreground"
														>
															<PencilIcon className="size-3" strokeWidth={1.5} />
															<span>编辑</span>
														</Button>
														<Button
															type="button"
															size="sm"
															variant="ghost"
															onClick={() => setConfirmDeleteId(exam.id)}
															aria-label="删除考试"
															className="h-7 gap-1 whitespace-nowrap px-2 text-[11px] text-muted-foreground hover:text-destructive"
														>
															<Trash2Icon className="size-3" />
															<span>删除</span>
														</Button>
													</>
												)}
											</div>
										</div>
									</div>
								);
							})}
						</div>
					) : null}

					{/* Upcoming Exams Overview */}
					<div className="mt-2 border-t border-border pt-4">
						<h3 className="mb-2 text-xs font-medium text-muted-foreground">近期全部待考（{upcomingExams.length}）</h3>
						{upcomingExams.length === 0 ? (
							<p className="text-xs text-muted-foreground">暂无待考日程，点击右上角「添加考试」开始规划。</p>
						) : (
							<div className="space-y-1.5">
								{upcomingExams.map((exam) => {
									const badge = countdownBadge(daysUntilExam(exam.date, today));
									return (
										<button
											key={exam.id}
											type="button"
											onClick={() => jumpToDate(exam.date)}
											className={cn(
												"flex w-full items-center justify-between gap-2.5 rounded-lg border px-3 py-2 text-left text-xs transition-colors hover:bg-accent/50",
												exam.date === selectedDate ? "border-foreground/50 bg-accent/30" : "border-border",
											)}
										>
											<div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
												<span data-lhzh-skip="" className="truncate font-medium text-foreground">{exam.title}</span>
												<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
													{exam.date}{exam.time ? ` ${exam.time}` : ""}
												</span>
											</div>
											<span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px]", badge.cls)}>{badge.text}</span>
										</button>
									);
								})}
							</div>
						)}
					</div>
				</section>
			</div>

			<ExamImportModal
				open={importOpen}
				courses={courses}
				existingExams={exams}
				onClose={() => setImportOpen(false)}
				onImported={({ createdCount, skippedCount }) => {
					void loadExams();
					setNotice({
						kind: "ok",
						text: skippedCount > 0
							? `已导入 ${createdCount} 场考试，跳过 ${skippedCount} 场重复考试。`
							: `已成功导入 ${createdCount} 场考试。`,
					});
				}}
			/>

			{/* Add / Edit Exam Modal */}
			{formOpen && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
					onClick={() => { if (!saving) setFormOpen(false); }}
				>
					<div
						className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-2xl"
						onClick={(e) => e.stopPropagation()}
					>
						<div className="flex items-center justify-between">
							<h2 className="text-sm font-semibold">{editingId ? "编辑考试" : "添加考试"}</h2>
							<button type="button" onClick={() => setFormOpen(false)} aria-label="关闭" className="rounded p-1 text-muted-foreground hover:text-foreground">
								<XIcon className="size-4" />
							</button>
						</div>

						<div className="mt-4 space-y-3 text-xs">
							<div className="space-y-1">
								<label className="block text-[11px] text-muted-foreground">考试名称 *</label>
								<Input
									value={formTitle}
									onChange={(e) => setFormTitle(e.target.value)}
									placeholder="例如：高等数学期末考试"
									className="h-8 text-xs"
									autoFocus
								/>
							</div>
							<div className="space-y-1">
								<label className="block text-[11px] text-muted-foreground">考试日期 *</label>
								<Input
									type="date"
									value={formDate}
									onChange={(e) => setFormDate(e.target.value)}
									className="h-8 text-xs"
								/>
							</div>
							<div className="space-y-1">
								<label className="block text-[11px] text-muted-foreground">考试时间（可选，几点几分到几点几分）</label>
								<div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
									<Input
										type="time"
										value={formStartTime}
										onChange={(e) => setFormStartTime(e.target.value)}
										aria-label="开始时间"
										className="h-8 text-xs"
									/>
									<span className="text-muted-foreground">–</span>
									<Input
										type="time"
										value={formEndTime}
										onChange={(e) => setFormEndTime(e.target.value)}
										aria-label="结束时间"
										className="h-8 text-xs"
									/>
								</div>
							</div>
							<div className="grid grid-cols-2 gap-2">
								<div className="space-y-1">
									<label className="block text-[11px] text-muted-foreground">关联课程</label>
									<select
										value={formCourseId}
										onChange={(e) => setFormCourseId(e.target.value)}
										className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
									>
										<option value="">不关联课程</option>
										{courses.map((c) => (
											<option key={c.id} value={c.id}>{c.name}</option>
										))}
									</select>
								</div>
								<div className="space-y-1">
									<label className="block text-[11px] text-muted-foreground">考前提醒</label>
									<select
										value={formReminderDays}
										onChange={(e) => setFormReminderDays(Number(e.target.value))}
										className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
									>
										{REMINDER_OPTIONS.map((opt) => (
											<option key={opt.value} value={opt.value}>{opt.label}</option>
										))}
									</select>
								</div>
							</div>
							<div className="space-y-1">
								<label className="block text-[11px] text-muted-foreground">考场 / 地点（可选）</label>
								<Input
									value={formLocation}
									onChange={(e) => setFormLocation(e.target.value)}
									placeholder="例如：教学楼 A302"
									className="h-8 text-xs"
								/>
							</div>
							<div className="space-y-1">
								<label className="block text-[11px] text-muted-foreground">复习范围 / 备注（可选）</label>
								<textarea
									rows={2}
									value={formNotes}
									onChange={(e) => setFormNotes(e.target.value)}
									placeholder="例如：第 1-6 章，重点看特征值与矩阵对角化"
									className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
								/>
							</div>
						</div>

						<div className="mt-5 flex justify-end gap-2">
							<Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setFormOpen(false)}>
								取消
							</Button>
							<Button type="button" size="sm" disabled={saving} onClick={() => void handleSubmitForm()}>
								{saving ? "保存中…" : "保存"}
							</Button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
