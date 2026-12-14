"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
	AlertTriangleIcon,
	ArrowLeftIcon,
	BookOpenIcon,
	CheckCircle2Icon,
	ChevronDownIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ChevronUpIcon,
	DownloadIcon,
	EyeIcon,
	HelpCircleIcon,
	ImageIcon,
	ListIcon,
	Loader2Icon,
	RotateCcwIcon,
	ScaleIcon,
	UploadIcon,
	XCircleIcon,
	XIcon,
} from "lucide-react";
import {
	rankStudyQueue,
	type LibraryCourse,
	type QdvlAttempt,
	type QdvlCheckpoint,
	type QdvlClaim,
	type QdvlDecision,
	type QdvlErrorTag,
	type QdvlEvidenceCandidate,
	type QdvlExportBundle,
	type QdvlMasteryRecord,
	type QdvlQuestionRecord,
	type QdvlQuestionStatus,
} from "@/src/core";
import { SidebarToggle } from "@/components/sidebar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
	QdvlEvidencePanel,
	type QdvlCourseDocumentSummary,
	type QdvlManualPinPayload,
	type QdvlTextExcerptItem,
} from "./qdvl-evidence-panel";
import { QdvlImportModal } from "./qdvl-import-modal";

type StudyFilter = "recommended" | "all" | "gradable" | "needs_review" | "due" | "wrong";
type StudyMode = "visual_first" | "question_first";
type StudyStep = "explore" | "recall" | "answer" | "feedback";

const FILTER_OPTIONS: Array<{ id: StudyFilter; label: string }> = [
	{ id: "recommended", label: "推荐队列" },
	{ id: "all", label: "全部" },
	{ id: "gradable", label: "可评分" },
	{ id: "needs_review", label: "待复核" },
	{ id: "due", label: "到期复习" },
	{ id: "wrong", label: "错题" },
];

const ERROR_TAG_CHIPS: Array<{ id: QdvlErrorTag; label: string }> = [
	{ id: "vocab", label: "词汇" },
	{ id: "concept", label: "概念" },
	{ id: "similar_structure", label: "相似结构" },
	{ id: "negation", label: "否定词" },
	{ id: "question_issue", label: "题目问题" },
	{ id: "unknown", label: "未知" },
];

const STATUS_BADGE: Record<QdvlQuestionStatus, { label: string; cls: string }> = {
	gradable: {
		label: "可评分",
		cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
	},
	practice_only: {
		label: "仅练习",
		cls: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
	},
	needs_review: {
		label: "待复核",
		cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
	},
	unparsed: {
		label: "无法切分",
		cls: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
	},
};

function generateEventId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return `qdvl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isDueNow(mastery: QdvlMasteryRecord | null | undefined): boolean {
	if (!mastery?.dueAt) return false;
	return Date.parse(mastery.dueAt) <= Date.now();
}

function hasConflictingClaims(question: QdvlQuestionRecord): boolean {
	const school = question.claims.find((c) => c.kind === "school_key");
	const review = question.claims.find((c) => c.kind === "personal_review");
	if (school && review) {
		const a = [...school.optionIds].sort().join(",");
		const b = [...review.optionIds].sort().join(",");
		if (a !== b) return true;
	}
	return question.status === "needs_review";
}

function claimKindLabel(kind: QdvlClaim["kind"]): string {
	if (kind === "school_key") return "学校参考答案";
	if (kind === "personal_review") return "个人复核答案";
	return "题干内联答案";
}

export function QdvlStudyView() {
	const router = useRouter();
	const searchParams = useSearchParams();
	const initialCourseId = searchParams.get("courseId") ?? "";
	const initialExamId = searchParams.get("examId") ?? "";

	// Courses & workspace
	const [courses, setCourses] = useState<LibraryCourse[]>([]);
	const [coursesLoading, setCoursesLoading] = useState(true);
	const [selectedCourseId, setSelectedCourseId] = useState<string>(initialCourseId);
	const [workspaceId, setWorkspaceId] = useState<string>("");

	// Questions & filter
	const [questions, setQuestions] = useState<QdvlQuestionRecord[]>([]);
	const [questionsLoading, setQuestionsLoading] = useState(false);
	const [filter, setFilter] = useState<StudyFilter>("recommended");
	const [activeQuestionId, setActiveQuestionId] = useState<string | null>(null);

	// Study mode & checkpoint state
	const [mode, setMode] = useState<StudyMode>("visual_first");
	const [step, setStep] = useState<StudyStep>("explore");
	const [masked, setMasked] = useState(false);
	const [resumeBanner, setResumeBanner] = useState<string | null>(null);
	const [checkpointHydrated, setCheckpointHydrated] = useState(false);

	// Answering & feedback state
	const [selectedChoiceIds, setSelectedChoiceIds] = useState<string[]>([]);
	const [attemptEventId, setAttemptEventId] = useState<string>(() => generateEventId());
	const [submittingAttempt, setSubmittingAttempt] = useState(false);
	const [lastAttempt, setLastAttempt] = useState<QdvlAttempt | null>(null);
	const [selectedErrorTag, setSelectedErrorTag] = useState<QdvlErrorTag | undefined>(undefined);
	const [taggingBusy, setTaggingBusy] = useState(false);
	const [decisionBusy, setDecisionBusy] = useState(false);

	// Evidence state
	const [candidates, setCandidates] = useState<QdvlEvidenceCandidate[]>([]);
	const [textExcerpts, setTextExcerpts] = useState<QdvlTextExcerptItem[]>([]);
	const [courseDocuments, setCourseDocuments] = useState<QdvlCourseDocumentSummary[]>([]);
	const [evidenceLoading, setEvidenceLoading] = useState(false);
	const [evidenceError, setEvidenceError] = useState<string | null>(null);

	// UI chrome state
	const [importModalOpen, setImportModalOpen] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [mobileFigureExpanded, setMobileFigureExpanded] = useState(true);
	const [bankMenuOpen, setBankMenuOpen] = useState(false);
	const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
	const bankMenuRef = useRef<HTMLDivElement>(null);
	const restoreInputRef = useRef<HTMLInputElement>(null);
	const saveCheckpointTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const handoffPushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const pushHandoffNow = useCallback((keepalive = false) => {
		if (handoffPushTimerRef.current) {
			clearTimeout(handoffPushTimerRef.current);
			handoffPushTimerRef.current = null;
		}
		void fetch("/api/sync/handoff", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "sync", direction: "push" }),
			...(keepalive ? { keepalive: true } : {}),
		}).catch(() => {});
	}, []);

	const scheduleHandoffPush = useCallback(() => {
		if (handoffPushTimerRef.current) {
			clearTimeout(handoffPushTimerRef.current);
		}
		handoffPushTimerRef.current = setTimeout(() => {
			handoffPushTimerRef.current = null;
			pushHandoffNow(false);
		}, 2_000);
	}, [pushHandoffNow]);

	useEffect(() => {
		const onVisibilityChange = () => {
			if (document.visibilityState === "hidden") {
				pushHandoffNow(true);
			}
		};
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			if (handoffPushTimerRef.current) {
				clearTimeout(handoffPushTimerRef.current);
				handoffPushTimerRef.current = null;
			}
		};
	}, [pushHandoffNow]);

	// Dismiss 题库 dropdown on outside click or Escape
	useEffect(() => {
		if (!bankMenuOpen) return;
		const onMouseDown = (e: MouseEvent) => {
			if (bankMenuRef.current && !bankMenuRef.current.contains(e.target as Node)) {
				setBankMenuOpen(false);
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setBankMenuOpen(false);
		};
		document.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [bankMenuOpen]);

	// Load courses on mount
	useEffect(() => {
		let cancelled = false;
		setCoursesLoading(true);
		void fetch("/api/library/courses", { cache: "no-store" })
			.then((r) => (r.ok ? r.json() : { courses: [] }))
			.then((data: { courses?: LibraryCourse[] }) => {
				if (cancelled) return;
				const list = Array.isArray(data.courses) ? data.courses : [];
				setCourses(list);
				setSelectedCourseId((prev) => {
					if (prev && list.some((c) => c.id === prev)) return prev;
					if (initialCourseId && list.some((c) => c.id === initialCourseId)) return initialCourseId;
					return list[0]?.id ?? "";
				});
			})
			.catch(() => {
				if (!cancelled) setCourses([]);
			})
			.finally(() => {
				if (!cancelled) setCoursesLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [initialCourseId]);

	const activeCourse = useMemo(
		() => courses.find((c) => c.id === selectedCourseId) ?? null,
		[courses, selectedCourseId],
	);

	// Load questions + checkpoint for selected course
	const loadCourseData = useCallback(async (courseId: string) => {
		if (!courseId) {
			setQuestions([]);
			setWorkspaceId("");
			setActiveQuestionId(null);
			setCheckpointHydrated(true);
			return;
		}
		setQuestionsLoading(true);
		setCheckpointHydrated(false);
		setResumeBanner(null);
		try {
			const qs = new URLSearchParams({ courseId });
			if (initialExamId) qs.set("examId", initialExamId);

			const [qRes, cpRes] = await Promise.all([
				fetch(`/api/qdvl/questions?${qs.toString()}`, { cache: "no-store" }),
				fetch(`/api/qdvl/checkpoint?courseId=${encodeURIComponent(courseId)}`, {
					cache: "no-store",
				}),
			]);

			const qData = (await qRes.json().catch(() => null)) as {
				workspaceId?: string;
				workspace?: { id?: string };
				questions?: QdvlQuestionRecord[];
				error?: string;
			} | null;
			if (!qRes.ok) {
				throw new Error(qData?.error || `加载题库失败 (HTTP ${qRes.status})`);
			}

			const loadedQuestions = Array.isArray(qData?.questions) ? qData.questions : [];
			const resolvedWorkspaceId =
				qData?.workspaceId || qData?.workspace?.id || loadedQuestions[0]?.workspaceId || "";

			setWorkspaceId(resolvedWorkspaceId);
			setQuestions(loadedQuestions);

			const cpData = (await cpRes.json().catch(() => null)) as {
				checkpoint?: QdvlCheckpoint | null;
			} | null;
			const cp = cpData?.checkpoint ?? null;

			if (cp) {
				setMode(cp.mode);
				setStep(cp.step);
				setMasked(Boolean(cp.masked));
				if (Array.isArray(cp.draftChoiceIds)) {
					setSelectedChoiceIds(cp.draftChoiceIds);
				}
				const target = cp.currentQuestionId
					? loadedQuestions.find((q) => q.id === cp.currentQuestionId)
					: null;
				if (target) {
					setActiveQuestionId(target.id);
					setResumeBanner(`上次停在原题 #${target.originalNo || target.id.slice(0, 6)}`);
				} else {
					const ranked = rankStudyQueue(loadedQuestions);
					setActiveQuestionId(ranked[0]?.id ?? loadedQuestions[0]?.id ?? null);
				}
			} else {
				const ranked = rankStudyQueue(loadedQuestions);
				setActiveQuestionId(ranked[0]?.id ?? loadedQuestions[0]?.id ?? null);
			}
		} catch (err) {
			setNotice({
				kind: "err",
				text: err instanceof Error ? err.message : "加载题库失败",
			});
			setQuestions([]);
			setActiveQuestionId(null);
		} finally {
			setQuestionsLoading(false);
			setCheckpointHydrated(true);
		}
	}, [initialExamId]);

	useEffect(() => {
		void loadCourseData(selectedCourseId);
	}, [selectedCourseId, loadCourseData]);

	// Filtered & ordered question list
	const filteredQuestions = useMemo(() => {
		if (filter === "recommended") {
			return rankStudyQueue(questions);
		}
		if (filter === "all") {
			return questions;
		}
		if (filter === "gradable") {
			return questions.filter((q) => q.status === "gradable");
		}
		if (filter === "needs_review") {
			return questions.filter((q) => hasConflictingClaims(q));
		}
		if (filter === "due") {
			return questions.filter((q) => isDueNow(q.mastery));
		}
		if (filter === "wrong") {
			return questions.filter((q) => (q.mastery?.wrongCount ?? 0) > 0);
		}
		return questions;
	}, [questions, filter]);

	const activeQuestion = useMemo(
		() =>
			questions.find((q) => q.id === activeQuestionId) ??
			filteredQuestions[0] ??
			null,
		[questions, filteredQuestions, activeQuestionId],
	);

	const activeIndexInList = useMemo(() => {
		if (!activeQuestion) return -1;
		return filteredQuestions.findIndex((q) => q.id === activeQuestion.id);
	}, [filteredQuestions, activeQuestion]);

	// Load evidence whenever activeQuestion changes
	const loadEvidence = useCallback(
		async (courseId: string, questionId: string | null) => {
			if (!courseId || !questionId) {
				setCandidates([]);
				setTextExcerpts([]);
				setCourseDocuments([]);
				return;
			}
			setEvidenceLoading(true);
			setEvidenceError(null);
			try {
				const res = await fetch(
					`/api/qdvl/questions/${encodeURIComponent(questionId)}/evidence?courseId=${encodeURIComponent(courseId)}`,
					{ cache: "no-store" },
				);
				const data = (await res.json().catch(() => null)) as {
					candidates?: QdvlEvidenceCandidate[];
					textExcerpts?: QdvlTextExcerptItem[];
					courseDocuments?: QdvlCourseDocumentSummary[];
					error?: string;
				} | null;
				if (!res.ok) {
					throw new Error(data?.error || `获取教材图证失败 (HTTP ${res.status})`);
				}
				setCandidates(Array.isArray(data?.candidates) ? data.candidates : []);
				setTextExcerpts(Array.isArray(data?.textExcerpts) ? data.textExcerpts : []);
				setCourseDocuments(Array.isArray(data?.courseDocuments) ? data.courseDocuments : []);
			} catch (err) {
				setEvidenceError(err instanceof Error ? err.message : "加载教材图证失败");
				setCandidates([]);
				setTextExcerpts([]);
			} finally {
				setEvidenceLoading(false);
			}
		},
		[],
	);

	useEffect(() => {
		void loadEvidence(selectedCourseId, activeQuestion?.id ?? null);
	}, [selectedCourseId, activeQuestion?.id, loadEvidence]);

	// Save checkpoint on question/mode/step/masked changes
	useEffect(() => {
		if (!checkpointHydrated || !selectedCourseId || !activeQuestion?.id) return;
		if (saveCheckpointTimerRef.current) {
			clearTimeout(saveCheckpointTimerRef.current);
		}
		saveCheckpointTimerRef.current = setTimeout(() => {
			void fetch("/api/qdvl/checkpoint", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseId: selectedCourseId,
					workspaceId: workspaceId || activeQuestion.workspaceId,
					currentQuestionId: activeQuestion.id,
					mode,
					step,
					masked,
					hintLevel: 0,
					draftChoiceIds: selectedChoiceIds,
					draftNote: "",
				}),
			})
				.then((res) => {
					if (res.ok) scheduleHandoffPush();
				})
				.catch(() => {});
		}, 350);
		return () => {
			if (saveCheckpointTimerRef.current) {
				clearTimeout(saveCheckpointTimerRef.current);
			}
		};
	}, [
		checkpointHydrated,
		selectedCourseId,
		workspaceId,
		activeQuestion?.id,
		activeQuestion?.workspaceId,
		mode,
		step,
		masked,
		selectedChoiceIds,
		scheduleHandoffPush,
	]);

	// Switch question helper
	const selectQuestion = useCallback(
		(questionId: string) => {
			setActiveQuestionId(questionId);
			setSelectedChoiceIds([]);
			setLastAttempt(null);
			setSelectedErrorTag(undefined);
			setAttemptEventId(generateEventId());
			setStep(mode === "visual_first" ? "explore" : "answer");
			setDrawerOpen(false);
		},
		[mode],
	);

	const handleToggleMode = (nextMode: StudyMode) => {
		setMode(nextMode);
		if (nextMode === "visual_first") {
			setStep("explore");
			setMasked(false);
		} else {
			setStep("answer");
		}
	};

	const handleCourseChange = (nextCourseId: string) => {
		setSelectedCourseId(nextCourseId);
		setSelectedChoiceIds([]);
		setLastAttempt(null);
		setSelectedErrorTag(undefined);
		setAttemptEventId(generateEventId());
		const url = nextCourseId
			? `/library/study?courseId=${encodeURIComponent(nextCourseId)}`
			: "/library/study";
		router.replace(url);
	};

	const handleToggleChoice = (optionId: string) => {
		if (lastAttempt) return;
		setSelectedChoiceIds([optionId]);
	};

	// Idempotent attempt submission
	const handleSubmitAttempt = async (overrideErrorTag?: QdvlErrorTag) => {
		if (!activeQuestion || !selectedCourseId) return;
		if (selectedChoiceIds.length === 0) {
			setNotice({ kind: "err", text: "请先选择一个选项后再提交。" });
			return;
		}
		if (hasConflictingClaims(activeQuestion) && !activeQuestion.decision) {
			setNotice({
				kind: "err",
				text: "该题存在待复核答案冲突，请先在上方选择采纳策略后再作答评分。",
			});
			return;
		}

		setSubmittingAttempt(true);
		setNotice(null);
		try {
			const res = await fetch("/api/qdvl/attempts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					eventId: attemptEventId,
					courseId: selectedCourseId,
					workspaceId: workspaceId || activeQuestion.workspaceId,
					questionId: activeQuestion.id,
					choiceIds: selectedChoiceIds,
					hintLevel: 0,
					errorTag: overrideErrorTag ?? selectedErrorTag,
				}),
			});
			const data = (await res.json().catch(() => null)) as {
				attempt?: QdvlAttempt;
				mastery?: QdvlMasteryRecord;
				error?: string;
			} | null;
			if (!res.ok || !data?.attempt) {
				throw new Error(data?.error || `提交作答失败 (HTTP ${res.status})`);
			}
			setLastAttempt(data.attempt);
			setStep("feedback");
			if (data.mastery) {
				setQuestions((prev) =>
					prev.map((q) =>
						q.id === activeQuestion.id ? { ...q, mastery: data.mastery! } : q,
					),
				);
			}
			scheduleHandoffPush();
		} catch (err) {
			setNotice({
				kind: "err",
				text: err instanceof Error ? err.message : "提交作答失败",
			});
		} finally {
			setSubmittingAttempt(false);
		}
	};

	// Error reason tag update (creates a fresh idempotent event if already submitted)
	const handleSelectErrorTag = async (tag: QdvlErrorTag) => {
		setSelectedErrorTag(tag);
		if (!activeQuestion || !selectedCourseId || !lastAttempt) return;
		setTaggingBusy(true);
		try {
			const tagEventId = generateEventId();
			const res = await fetch("/api/qdvl/attempts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					eventId: tagEventId,
					courseId: selectedCourseId,
					workspaceId: workspaceId || activeQuestion.workspaceId,
					questionId: activeQuestion.id,
					choiceIds: lastAttempt.choiceIds,
					hintLevel: lastAttempt.hintLevel,
					errorTag: tag,
				}),
			});
			const data = (await res.json().catch(() => null)) as {
				attempt?: QdvlAttempt;
				mastery?: QdvlMasteryRecord;
			} | null;
			if (res.ok && data?.mastery) {
				setQuestions((prev) =>
					prev.map((q) =>
						q.id === activeQuestion.id ? { ...q, mastery: data.mastery! } : q,
					),
				);
				setNotice({ kind: "ok", text: "已记录本题错因标签。" });
				scheduleHandoffPush();
			}
		} finally {
			setTaggingBusy(false);
		}
	};

	// Dispute / Review decision handler
	const handleDecision = async (
		policy: "school_key" | "personal_review" | "practice_only",
	) => {
		if (!activeQuestion || !selectedCourseId || decisionBusy) return;
		const matchingClaim =
			policy === "school_key"
				? activeQuestion.claims.find((c) => c.kind === "school_key")
				: policy === "personal_review"
					? activeQuestion.claims.find((c) => c.kind === "personal_review")
					: undefined;

		setDecisionBusy(true);
		setNotice(null);
		try {
			const res = await fetch(
				`/api/qdvl/questions/${encodeURIComponent(activeQuestion.id)}/decision`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						courseId: selectedCourseId,
						policy,
						claimId: matchingClaim?.id ?? null,
						optionIds: policy === "practice_only" ? [] : (matchingClaim?.optionIds ?? []),
						rationale: matchingClaim?.rationale ?? "",
					}),
				},
			);
			const data = (await res.json().catch(() => null)) as {
				decision?: QdvlDecision;
				question?: QdvlQuestionRecord;
				error?: string;
			} | null;
			if (!res.ok) {
				throw new Error(data?.error || `保存复核决定失败 (HTTP ${res.status})`);
			}
			const nextStatus: QdvlQuestionStatus =
				policy === "practice_only"
					? "practice_only"
					: (matchingClaim?.optionIds?.length ?? 0) > 0
						? "gradable"
						: activeQuestion.status;

			setQuestions((prev) =>
				prev.map((q) =>
					q.id === activeQuestion.id
						? data?.question ?? {
								...q,
								status: nextStatus,
								decision: data?.decision ?? q.decision,
							}
						: q,
				),
			);
			setNotice({
				kind: "ok",
				text:
					policy === "school_key"
						? "已采纳学校参考答案，现在可以正常评分。"
						: policy === "personal_review"
							? "已采纳个人复核答案，现在可以正常评分。"
							: "已标为仅练习题（不计入错题扣分）。",
			});
			scheduleHandoffPush();
		} catch (err) {
			setNotice({
				kind: "err",
				text: err instanceof Error ? err.message : "保存复核决定失败",
			});
		} finally {
			setDecisionBusy(false);
		}
	};

	// Evidence pin / unpin / manual pin
	const handlePinCandidate = async (candidate: QdvlEvidenceCandidate) => {
		if (!activeQuestion || !selectedCourseId) return;
		const res = await fetch(
			`/api/qdvl/questions/${encodeURIComponent(activeQuestion.id)}/evidence`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseId: selectedCourseId,
					workspaceId: workspaceId || activeQuestion.workspaceId,
					docId: candidate.docId,
					docSha256: candidate.docSha256,
					docTitle: candidate.docTitle,
					locatorKind: candidate.locatorKind,
					figureRelPath: candidate.figureRelPath,
					pageNo: candidate.pageNo,
					caption: candidate.caption,
					sourceLabel: candidate.sourceLabel,
				}),
			},
		);
		if (!res.ok) {
			const data = (await res.json().catch(() => null)) as { error?: string } | null;
			setNotice({ kind: "err", text: data?.error || "固定原图失败" });
			return;
		}
		setNotice({ kind: "ok", text: "已固定为本题教材原图。" });
		scheduleHandoffPush();
		await loadEvidence(selectedCourseId, activeQuestion.id);
	};

	const handleUnpinCandidate = async (candidate: QdvlEvidenceCandidate) => {
		if (!activeQuestion || !selectedCourseId) return;
		const linkId = candidate.id.replace(/^pinned:/, "");
		const res = await fetch(
			`/api/qdvl/questions/${encodeURIComponent(activeQuestion.id)}/evidence?courseId=${encodeURIComponent(selectedCourseId)}&linkId=${encodeURIComponent(linkId)}`,
			{ method: "DELETE" },
		);
		if (res.ok) {
			setNotice({ kind: "ok", text: "已取消固定原图。" });
			scheduleHandoffPush();
			await loadEvidence(selectedCourseId, activeQuestion.id);
		}
	};

	const handleManualPin = async (payload: QdvlManualPinPayload) => {
		if (!activeQuestion || !selectedCourseId) return;
		const res = await fetch(
			`/api/qdvl/questions/${encodeURIComponent(activeQuestion.id)}/evidence`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseId: selectedCourseId,
					workspaceId: workspaceId || activeQuestion.workspaceId,
					...payload,
				}),
			},
		);
		if (!res.ok) {
			const data = (await res.json().catch(() => null)) as { error?: string } | null;
			setNotice({ kind: "err", text: data?.error || "手动指定原图失败" });
			return;
		}
		setNotice({ kind: "ok", text: "已手动固定本题教材原图/原页。" });
		scheduleHandoffPush();
		await loadEvidence(selectedCourseId, activeQuestion.id);
	};

	// Export / Restore JSON bundle (direct HTTP download for Android WebView DownloadListener compatibility)
	const handleExportJson = () => {
		if (!selectedCourseId) return;
		setBankMenuOpen(false);
		const url = `/api/qdvl/export?courseId=${encodeURIComponent(selectedCourseId)}&download=1`;
		const a = document.createElement("a");
		a.href = url;
		a.download = "";
		a.rel = "noopener";
		document.body.appendChild(a);
		a.click();
		a.remove();
		setNotice({ kind: "ok", text: "已开始下载学习记录与固定图证 JSON 备份。" });
	};

	const handleRestoreJson = async (file: File | undefined) => {
		if (!file || !selectedCourseId) return;
		setBankMenuOpen(false);
		try {
			const text = await file.text();
			const parsed = JSON.parse(text) as QdvlExportBundle;
			const res = await fetch(
				`/api/qdvl/export?courseId=${encodeURIComponent(selectedCourseId)}`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ courseId: selectedCourseId, bundle: parsed }),
				},
			);
			const data = (await res.json().catch(() => null)) as { error?: string } | null;
			if (!res.ok) {
				throw new Error(data?.error || `恢复失败 (HTTP ${res.status})`);
			}
			setNotice({ kind: "ok", text: "已恢复学习记录、复核决定与固定图证。" });
			await loadCourseData(selectedCourseId);
		} catch (err) {
			setNotice({
				kind: "err",
				text: err instanceof Error ? err.message : "恢复备份失败",
			});
		}
	};

	const handlePrevQuestion = () => {
		if (activeIndexInList > 0) {
			selectQuestion(filteredQuestions[activeIndexInList - 1]!.id);
		}
	};

	const handleNextQuestion = () => {
		if (activeIndexInList >= 0 && activeIndexInList < filteredQuestions.length - 1) {
			selectQuestion(filteredQuestions[activeIndexInList + 1]!.id);
		}
	};

	const handleRetryQuestion = () => {
		setSelectedChoiceIds([]);
		setLastAttempt(null);
		setSelectedErrorTag(undefined);
		setAttemptEventId(generateEventId());
		setStep("answer");
	};

	const correctOptionIds = useMemo(() => {
		if (!activeQuestion) return new Set<string>();
		if (activeQuestion.decision?.optionIds?.length) {
			return new Set(activeQuestion.decision.optionIds);
		}
		if (activeQuestion.status === "gradable" && activeQuestion.claims[0]?.optionIds?.length) {
			return new Set(activeQuestion.claims[0].optionIds);
		}
		return new Set<string>();
	}, [activeQuestion]);

	const questionMapList = (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<div className="flex items-center justify-between border-b border-border px-3 py-2 text-xs">
				<span className="font-semibold">题单地图 ({filteredQuestions.length})</span>
				<span className="text-[10px] text-muted-foreground">共 {questions.length} 题</span>
			</div>
			<div className="flex-1 space-y-1 overflow-y-auto p-2">
				{filteredQuestions.length === 0 ? (
					<div className="p-3 text-center text-xs text-muted-foreground">
						当前筛选条件下暂无题目
					</div>
				) : (
					filteredQuestions.map((q) => {
						const isActive = q.id === activeQuestion?.id;
						const badge = STATUS_BADGE[q.status];
						const wrongCount = q.mastery?.wrongCount ?? 0;
						const streak = q.mastery?.correctStreak ?? 0;
						return (
							<button
								key={q.id}
								type="button"
								onClick={() => selectQuestion(q.id)}
								className={cn(
									"w-full rounded-md border px-2.5 py-2 text-left transition",
									isActive
										? "border-primary bg-primary/10"
										: "border-transparent hover:border-border hover:bg-muted/50",
								)}
							>
								<div className="flex items-center justify-between gap-1.5">
									<span className="font-mono text-xs font-semibold text-foreground">
										#{q.originalNo || "?"}
									</span>
									<div className="flex items-center gap-1">
										{wrongCount > 0 && (
											<span className="rounded bg-rose-500/15 px-1 py-0.5 text-[9px] text-rose-700 dark:text-rose-300">
												错{wrongCount}
											</span>
										)}
										{streak > 0 && (
											<span className="rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] text-emerald-700 dark:text-emerald-300">
												✓{streak}
											</span>
										)}
										<span
											className={cn(
												"rounded border px-1 py-0.5 text-[9px]",
												badge.cls,
											)}
										>
											{badge.label}
										</span>
									</div>
								</div>
								<p
									data-lhzh-skip=""
									className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground"
								>
									{q.stem}
								</p>
							</button>
						);
					})
				)}
			</div>
		</div>
	);

	const showDisputeCard = Boolean(
		activeQuestion &&
			(hasConflictingClaims(activeQuestion) || activeQuestion.claims.length > 1),
	);
	const blockedByConflict = Boolean(
		activeQuestion && hasConflictingClaims(activeQuestion) && !activeQuestion.decision,
	);

	const questionPanel = (
		<div className="flex h-full min-h-0 flex-col bg-background">
			{!activeQuestion ? (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
					<BookOpenIcon className="size-8 text-muted-foreground/60" />
					<div className="space-y-1">
						<p className="text-sm font-medium">还没有导入题库</p>
						<p className="max-w-xs text-xs text-muted-foreground">
							导入课程题库 Markdown（可附带学校参考答案与个人复核说明），即可自动匹配当前课程的教材原图并开始学习。
						</p>
					</div>
					<Button
						type="button"
						size="sm"
						disabled={!selectedCourseId}
						onClick={() => setImportModalOpen(true)}
						className="h-8 text-xs"
					>
						<UploadIcon className="mr-1.5 size-3.5" /> 导入题库 Markdown
					</Button>
				</div>
			) : (
				<div className="flex-1 space-y-4 overflow-y-auto p-3.5 pb-20 md:pb-4">
					{/* Question Header */}
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="rounded bg-primary/15 px-2 py-0.5 font-mono text-xs font-semibold text-primary">
								原题 #{activeQuestion.originalNo || "?"}
							</span>
							<span
								className={cn(
									"rounded border px-1.5 py-0.5 text-[10px] font-medium",
									STATUS_BADGE[activeQuestion.status].cls,
								)}
							>
								{STATUS_BADGE[activeQuestion.status].label}
							</span>
							{activeQuestion.section && (
								<span
									data-lhzh-skip=""
									className="max-w-[160px] truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
								>
									{activeQuestion.section}
								</span>
							)}
						</div>

						<div className="hidden items-center gap-1 md:flex">
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={activeIndexInList <= 0}
								onClick={handlePrevQuestion}
								className="h-7 w-7 p-0"
								aria-label="上一题"
							>
								<ChevronLeftIcon className="size-3.5" />
							</Button>
							<span className="px-1 font-mono text-[11px] text-muted-foreground">
								{activeIndexInList >= 0 ? activeIndexInList + 1 : 0}/{filteredQuestions.length}
							</span>
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={
									activeIndexInList < 0 ||
									activeIndexInList >= filteredQuestions.length - 1
								}
								onClick={handleNextQuestion}
								className="h-7 w-7 p-0"
								aria-label="下一题"
							>
								<ChevronRightIcon className="size-3.5" />
							</Button>
						</div>
					</div>

					{/* Visual-first step helper */}
					{mode === "visual_first" && step === "explore" && !lastAttempt && (
						<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
							<span className="text-foreground/90">
								先看左侧教材原图弄懂结构，准备好后点击下方作答。
							</span>
							<Button
								type="button"
								size="sm"
								variant="secondary"
								onClick={() => {
									setMasked(true);
									setStep("recall");
								}}
								className="h-7 px-2 text-[11px]"
							>
								<EyeIcon className="mr-1 size-3" /> 遮图回忆再答题
							</Button>
						</div>
					)}

					{/* Dispute / Review Card */}
					{showDisputeCard && (
						<div className="space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
							<div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-200">
								<ScaleIcon className="size-4 shrink-0" />
								<span>
									{activeQuestion.decision
										? "复核答案对比（已确认策略，可随时修改）"
										: "待复核：存在答案分歧或异常，系统不会静默判分"}
								</span>
							</div>
							{activeQuestion.statusReason && (
								<p className="text-[11px] text-amber-800/90 dark:text-amber-200/90">
									原因：{activeQuestion.statusReason}
								</p>
							)}
							<div className="grid gap-2 sm:grid-cols-2">
								{activeQuestion.claims.map((claim) => (
									<div
										key={claim.id}
										className="rounded-md border border-amber-500/30 bg-background/90 p-2 text-xs"
									>
										<div className="flex items-center justify-between gap-1 text-[11px] font-medium">
											<span>{claimKindLabel(claim.kind)}</span>
											<span
												data-lhzh-skip=""
												className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]"
											>
												{claim.rawKey || "无"}
											</span>
										</div>
										{claim.rationale && (
											<p
												data-lhzh-skip=""
												className="mt-1 whitespace-pre-wrap text-[11px] text-muted-foreground"
											>
												{claim.rationale}
											</p>
										)}
									</div>
								))}
							</div>
							<div className="flex flex-wrap gap-1.5">
								<Button
									type="button"
									size="sm"
									variant={
										activeQuestion.decision?.policy === "school_key"
											? "default"
											: "outline"
									}
									disabled={
										decisionBusy ||
										!activeQuestion.claims.some((c) => c.kind === "school_key")
									}
									onClick={() => void handleDecision("school_key")}
									className="h-7 px-2 text-[11px]"
								>
									采纳学校答案
								</Button>
								<Button
									type="button"
									size="sm"
									variant={
										activeQuestion.decision?.policy === "personal_review"
											? "default"
											: "outline"
									}
									disabled={
										decisionBusy ||
										!activeQuestion.claims.some((c) => c.kind === "personal_review")
									}
									onClick={() => void handleDecision("personal_review")}
									className="h-7 px-2 text-[11px]"
								>
									采纳复核答案
								</Button>
								<Button
									type="button"
									size="sm"
									variant={
										activeQuestion.decision?.policy === "practice_only"
											? "default"
											: "outline"
									}
									disabled={decisionBusy}
									onClick={() => void handleDecision("practice_only")}
									className="h-7 px-2 text-[11px]"
								>
									标为仅练习
								</Button>
							</div>
						</div>
					)}

					{/* Original Question Stem (STRICTLY protected by data-lhzh-skip="") */}
					<div className="rounded-lg border border-border bg-card p-3.5">
						<div
							data-lhzh-skip=""
							className="whitespace-pre-wrap text-sm leading-relaxed font-medium text-foreground"
						>
							{activeQuestion.stem}
						</div>
					</div>

					{/* Options (STRICTLY protected by data-lhzh-skip="") */}
					<div className="space-y-2">
						{activeQuestion.options.map((opt) => {
							const isSelected = selectedChoiceIds.includes(opt.id);
							const showAnswerState = Boolean(lastAttempt && lastAttempt.gradable);
							const isCorrectOpt = showAnswerState && correctOptionIds.has(opt.id);
							const isWrongSelected =
								showAnswerState && isSelected && !correctOptionIds.has(opt.id);

							return (
								<button
									key={opt.id}
									type="button"
									disabled={Boolean(lastAttempt)}
									onClick={() => handleToggleChoice(opt.id)}
									className={cn(
										"flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left text-xs transition",
										isCorrectOpt
											? "border-emerald-500 bg-emerald-500/10 text-foreground"
											: isWrongSelected
												? "border-rose-500 bg-rose-500/10 text-foreground"
												: isSelected
													? "border-primary bg-primary/10 text-foreground"
													: "border-border bg-background hover:border-foreground/40 hover:bg-muted/40",
									)}
								>
									<span
										data-lhzh-skip=""
										className={cn(
											"mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border font-mono text-[11px] font-semibold",
											isCorrectOpt
												? "border-emerald-600 bg-emerald-600 text-white"
												: isWrongSelected
													? "border-rose-600 bg-rose-600 text-white"
													: isSelected
														? "border-primary bg-primary text-primary-foreground"
														: "border-border text-muted-foreground",
										)}
									>
										{opt.label}
									</span>
									<span
										data-lhzh-skip=""
										className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed"
									>
										{opt.text}
									</span>
								</button>
							);
						})}
					</div>

					{/* Submit / Retry Action Row (desktop/tablet) */}
					<div className="hidden items-center gap-2 md:flex">
						{!lastAttempt ? (
							<Button
								type="button"
								size="sm"
								disabled={
									submittingAttempt ||
									selectedChoiceIds.length === 0 ||
									blockedByConflict
								}
								onClick={() => void handleSubmitAttempt()}
								className="h-8 flex-1 text-xs"
							>
								{submittingAttempt && (
									<Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
								)}
								{blockedByConflict
									? "请先确认上方复核策略"
									: activeQuestion.status === "practice_only"
										? "记录练习作答"
										: "提交答案"}
							</Button>
						) : (
							<>
								<Button
									type="button"
									size="sm"
									variant="outline"
									onClick={handleRetryQuestion}
									className="h-8 text-xs"
								>
									<RotateCcwIcon className="mr-1.5 size-3.5" /> 再练一次
								</Button>
								<Button
									type="button"
									size="sm"
									disabled={
										activeIndexInList < 0 ||
										activeIndexInList >= filteredQuestions.length - 1
									}
									onClick={handleNextQuestion}
									className="h-8 flex-1 text-xs"
								>
									下一题 <ChevronRightIcon className="ml-1 size-3.5" />
								</Button>
							</>
						)}
					</div>

					{/* Feedback & 6 Error-Reason Chips */}
					{lastAttempt && (
						<div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
							<div className="flex items-center justify-between gap-2">
								{lastAttempt.gradable ? (
									lastAttempt.isCorrect ? (
										<div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
											<CheckCircle2Icon className="size-4" />
											<span>回答正确！</span>
										</div>
									) : (
										<div className="flex items-center gap-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
											<XCircleIcon className="size-4" />
											<span>回答有误，已加入明日到期复习</span>
										</div>
									)
								) : (
									<div className="flex items-center gap-1.5 text-xs font-semibold text-sky-700 dark:text-sky-300">
										<HelpCircleIcon className="size-4" />
										<span>已记录本次练习作答（本题为仅练习模式）</span>
									</div>
								)}
								{masked && (
									<Button
										type="button"
										size="sm"
										variant="ghost"
										onClick={() => setMasked(false)}
										className="h-6 px-2 text-[11px]"
									>
										揭晓原图
									</Button>
								)}
							</div>

							{activeQuestion.decision?.rationale && (
								<div className="rounded bg-background p-2 text-[11px] leading-relaxed text-foreground/90">
									<span className="font-medium text-muted-foreground">解析：</span>
									<span data-lhzh-skip="">{activeQuestion.decision.rationale}</span>
								</div>
							)}

							{/* 6 Error-Reason Chips */}
							<div className="space-y-1.5">
								<div className="flex items-center justify-between text-[11px] text-muted-foreground">
									<span>标记错因 / 复盘标签：</span>
									{taggingBusy && <Loader2Icon className="size-3 animate-spin" />}
								</div>
								<div className="flex flex-wrap gap-1.5">
									{ERROR_TAG_CHIPS.map((chip) => {
										const active = selectedErrorTag === chip.id;
										return (
											<button
												key={chip.id}
												type="button"
												disabled={taggingBusy}
												onClick={() => void handleSelectErrorTag(chip.id)}
												className={cn(
													"rounded-full border px-2.5 py-1 text-[11px] transition",
													active
														? "border-primary bg-primary text-primary-foreground"
														: "border-border bg-background text-foreground hover:border-foreground/40",
												)}
											>
												{chip.label}
											</button>
										);
									})}
								</div>
							</div>
						</div>
					)}
				</div>
			)}
		</div>
	);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Top Toolbar */}
			<header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 sm:px-4">
				<div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
					<SidebarToggle />
					<Link
						href="/library"
						aria-label="返回资料库"
						className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
					>
						<ArrowLeftIcon className="size-3.5" />
						<span className="hidden sm:inline">资料库</span>
					</Link>

					{/* Course selector */}
					<select
						aria-label="选择课程"
						disabled={coursesLoading || courses.length === 0}
						value={selectedCourseId}
						onChange={(e) => handleCourseChange(e.target.value)}
						className="h-8 min-w-0 max-w-[136px] truncate rounded-md border border-input bg-background px-2 text-xs sm:max-w-[200px]"
					>
						{courses.length === 0 ? (
							<option value="">暂无课程</option>
						) : (
							courses.map((c) => (
								<option key={c.id} value={c.id}>
									{c.name}
								</option>
							))
						)}
					</select>

					{/* Drawer toggle for < 1100px */}
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setDrawerOpen(true)}
						aria-label={`打开题单 (${filteredQuestions.length} 题)`}
						className="h-8 shrink-0 px-2 text-xs min-[1100px]:hidden"
					>
						<ListIcon className="size-3.5 sm:mr-1" />
						<span className="ml-1 sm:ml-0">
							<span className="hidden sm:inline">题单 </span>
							{filteredQuestions.length}
						</span>
					</Button>
				</div>

				<div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
					{/* Study Entry Mode Toggle */}
					<div className="inline-flex shrink-0 rounded-md border border-input bg-muted/40 p-0.5 text-xs">
						<button
							type="button"
							onClick={() => handleToggleMode("visual_first")}
							className={cn(
								"whitespace-nowrap rounded px-2 py-1 text-[11px] font-medium transition sm:px-2.5",
								mode === "visual_first"
									? "bg-background text-foreground shadow-xs"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							看图学
						</button>
						<button
							type="button"
							onClick={() => handleToggleMode("question_first")}
							className={cn(
								"whitespace-nowrap rounded px-2 py-1 text-[11px] font-medium transition sm:px-2.5",
								mode === "question_first"
									? "bg-background text-foreground shadow-xs"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							做原题
						</button>
					</div>

					{/* Consolidated 题库 dropdown menu */}
					<div ref={bankMenuRef} className="relative">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={!selectedCourseId}
							aria-haspopup="menu"
							aria-expanded={bankMenuOpen}
							onClick={() => setBankMenuOpen((prev) => !prev)}
							className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-xs"
						>
							<span>题库</span>
							<ChevronDownIcon
								className={cn(
									"size-3.5 text-muted-foreground transition-transform",
									bankMenuOpen && "rotate-180",
								)}
							/>
						</Button>
						{bankMenuOpen && (
							<div
								role="menu"
								className="lh-glass-menu absolute right-0 top-9 z-40 w-40 p-1.5 text-xs text-popover-foreground"
							>
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setBankMenuOpen(false);
										setImportModalOpen(true);
									}}
									className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-accent"
								>
									<UploadIcon className="size-3.5" /> 导入题库
								</button>
								<div className="my-1 border-t border-border/70" />
								<button
									type="button"
									role="menuitem"
									onClick={() => void handleExportJson()}
									className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-accent"
								>
									<DownloadIcon className="size-3.5" /> 导出记录
								</button>
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setBankMenuOpen(false);
										restoreInputRef.current?.click();
									}}
									className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left hover:bg-accent"
								>
									<UploadIcon className="size-3.5" /> 恢复记录
								</button>
							</div>
						)}
						<input
							ref={restoreInputRef}
							type="file"
							accept="application/json,.json"
							className="hidden"
							onChange={(e) => {
								void handleRestoreJson(e.target.files?.[0]);
								e.target.value = "";
							}}
						/>
					</div>
				</div>
			</header>

			{/* Single-Row Horizontally Scrollable Filter Pills */}
			<div className="border-b border-border bg-muted/15 px-3 py-1.5 sm:px-4">
				<div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
					{FILTER_OPTIONS.map((opt) => (
						<button
							key={opt.id}
							type="button"
							onClick={() => setFilter(opt.id)}
							className={cn(
								"shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
								filter === opt.id
									? "border-primary bg-primary text-primary-foreground"
									: "border-border bg-background text-muted-foreground hover:text-foreground",
							)}
						>
							{opt.label}
						</button>
					))}
				</div>
			</div>

			{/* Compact Resume / Notice Strip (only rendered when active) */}
			{(resumeBanner || notice) && (
				<div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/10 px-3 py-1.5 sm:px-4">
					{resumeBanner && (
						<span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[11px] text-primary">
							<span>{resumeBanner}</span>
							<button
								type="button"
								onClick={() => setResumeBanner(null)}
								aria-label="关闭恢复提示"
								className="hover:opacity-70"
							>
								<XIcon className="size-3" />
							</button>
						</span>
					)}
					{notice && (
						<span
							className={cn(
								"inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px]",
								notice.kind === "ok"
									? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
									: "bg-destructive/15 text-destructive",
							)}
						>
							{notice.kind === "err" && <AlertTriangleIcon className="size-3" />}
							<span>{notice.text}</span>
							<button
								type="button"
								onClick={() => setNotice(null)}
								aria-label="关闭提示"
								className="hover:opacity-70"
							>
								<XIcon className="size-3" />
							</button>
						</span>
					)}
				</div>
			)}

			{/* Main Adaptive Workbench */}
			{questionsLoading ? (
				<div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
					<Loader2Icon className="size-4 animate-spin" />
					<span>正在加载题库与学习进度…</span>
				</div>
			) : (
				<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[1fr_340px] min-[1100px]:grid-cols-[240px_1fr_360px]">
					{/* Desktop Left Question Map (>= 1100px) */}
					<aside className="hidden min-h-0 border-r border-border min-[1100px]:flex min-[1100px]:flex-col">
						{questionMapList}
					</aside>

					{/* Mobile (< 720px) Collapsible Top Figure Preview */}
					<div className="border-b border-border md:hidden">
						<button
							type="button"
							onClick={() => setMobileFigureExpanded((prev) => !prev)}
							className="flex w-full items-center justify-between bg-muted/30 px-3 py-2 text-xs font-medium"
						>
							<span className="flex items-center gap-1.5">
								<ImageIcon className="size-3.5 text-muted-foreground" />
								教材原图预览（{candidates.length} 候选）
							</span>
							{mobileFigureExpanded ? (
								<ChevronUpIcon className="size-4 text-muted-foreground" />
							) : (
								<ChevronDownIcon className="size-4 text-muted-foreground" />
							)}
						</button>
						{mobileFigureExpanded && (
							<div className="max-h-[42vh] overflow-y-auto">
								<QdvlEvidencePanel
									compact
									questionId={activeQuestion?.id ?? null}
									questionNo={activeQuestion?.originalNo}
									candidates={candidates}
									textExcerpts={textExcerpts}
									courseDocuments={courseDocuments}
									loading={evidenceLoading}
									error={evidenceError}
									masked={masked}
									onToggleMask={() => setMasked((prev) => !prev)}
									onPinCandidate={handlePinCandidate}
									onUnpinCandidate={handleUnpinCandidate}
									onManualPin={handleManualPin}
								/>
							</div>
						)}
					</div>

					{/* Tablet & Desktop Center Evidence Panel (>= 720px) */}
					<section className="hidden min-h-0 border-r border-border md:flex md:flex-col">
						<QdvlEvidencePanel
							questionId={activeQuestion?.id ?? null}
							questionNo={activeQuestion?.originalNo}
							candidates={candidates}
							textExcerpts={textExcerpts}
							courseDocuments={courseDocuments}
							loading={evidenceLoading}
							error={evidenceError}
							masked={masked}
							onToggleMask={() => setMasked((prev) => !prev)}
							onPinCandidate={handlePinCandidate}
							onUnpinCandidate={handleUnpinCandidate}
							onManualPin={handleManualPin}
						/>
					</section>

					{/* Right Active Question & Feedback Panel */}
					<section className="flex min-h-0 flex-1 flex-col overflow-hidden">
						{questionPanel}
					</section>

					{/* Mobile Sticky Bottom Action Bar (< 720px) */}
					{activeQuestion && (
						<div className="sticky bottom-0 z-20 flex items-center gap-2 border-t border-border bg-background/95 px-3 py-2 backdrop-blur-xs md:hidden">
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={activeIndexInList <= 0}
								onClick={handlePrevQuestion}
								className="h-9 px-2.5 text-xs"
								aria-label="上一题"
							>
								<ChevronLeftIcon className="size-4" />
							</Button>
							{!lastAttempt ? (
								<Button
									type="button"
									size="sm"
									disabled={
										submittingAttempt ||
										selectedChoiceIds.length === 0 ||
										blockedByConflict
									}
									onClick={() => void handleSubmitAttempt()}
									className="h-9 flex-1 text-xs"
								>
									{submittingAttempt && (
										<Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
									)}
									{blockedByConflict ? "先确认复核策略" : "提交答案"}
								</Button>
							) : (
								<Button
									type="button"
									size="sm"
									onClick={handleNextQuestion}
									disabled={
										activeIndexInList < 0 ||
										activeIndexInList >= filteredQuestions.length - 1
									}
									className="h-9 flex-1 text-xs"
								>
									下一题 <ChevronRightIcon className="ml-1 size-4" />
								</Button>
							)}
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={
									activeIndexInList < 0 ||
									activeIndexInList >= filteredQuestions.length - 1
								}
								onClick={handleNextQuestion}
								className="h-9 px-2.5 text-xs"
								aria-label="下一题"
							>
								<ChevronRightIcon className="size-4" />
							</Button>
						</div>
					)}
				</div>
			)}

			{/* Slide-over Question Drawer for < 1100px */}
			{drawerOpen && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label="题单抽屉"
					className="fixed inset-0 z-40 flex bg-black/50 min-[1100px]:hidden"
					onClick={(e) => {
						if (e.target === e.currentTarget) setDrawerOpen(false);
					}}
				>
					<div className="flex h-full w-72 max-w-[85vw] flex-col border-r border-border bg-background shadow-xl">
						<div className="flex items-center justify-between border-b border-border px-3 py-2.5">
							<span className="text-xs font-semibold">题单导航</span>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => setDrawerOpen(false)}
								className="h-7 w-7 p-0"
								aria-label="关闭题单抽屉"
							>
								<XIcon className="size-4" />
							</Button>
						</div>
						<div className="min-h-0 flex-1">{questionMapList}</div>
					</div>
				</div>
			)}

			{/* Import Modal */}
			<QdvlImportModal
				open={importModalOpen}
				courseId={selectedCourseId}
				courseName={activeCourse?.name}
				onClose={() => setImportModalOpen(false)}
				onImported={() => {
					setNotice({ kind: "ok", text: "题库导入成功，正在刷新题单与教材图证。" });
					void loadCourseData(selectedCourseId);
				}}
			/>
		</div>
	);
}
