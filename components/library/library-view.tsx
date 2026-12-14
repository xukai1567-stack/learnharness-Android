"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
	AlertTriangleIcon,
	ArrowLeftIcon,
	BookOpenIcon,
	CheckSquareIcon,
	ChevronDownIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	ChevronUpIcon,
	QrCodeIcon,
	Columns2Icon,
	DownloadIcon,
	FileArchiveIcon,
	FileTextIcon,
	FolderIcon,
	FolderInputIcon,
	FolderPlusIcon,
	HardDriveIcon,
	ImageIcon,
	ListChecksIcon,
	ListTreeIcon,
	Loader2Icon,
	MoreHorizontalIcon,
	PlayIcon,
	PlusIcon,
	RefreshCwIcon,
	RouteIcon,
	SearchIcon,
	SettingsIcon,
	ShieldAlertIcon,
	SlidersHorizontalIcon,
	SparklesIcon,
	SquareIcon,
	Trash2Icon,
	UploadIcon,
	XCircleIcon,
	XIcon,
} from "lucide-react";
import { ImageLightbox } from "./image-lightbox";
import { LibraryMarkdown } from "./library-markdown";
import { PdfPageCompare } from "./pdf-page-compare";
import {
	NotionIconBadge,
	NotionIconButton,
	getCourseNotionIcon,
	getDocNotionIcon,
} from "@/components/ui/notion-icons";
import { StorageDialog } from "./storage-dialog";
import { SyncDialog } from "./sync-dialog";
import { CourseImportModal } from "./course-import-modal";
import {
	TextbookAiCompanion,
	type TextbookCompanionContext,
	type TextbookCompanionPrompt,
} from "./textbook-ai-companion";
import {
	computeScrollPercent,
	DEFAULT_LIBRARY_PARSER_SETTINGS,
	DEFAULT_READER_PREFS,
	findChapterIndexForPage,
	isRemoteParserProvider,
	parseReaderPrefs,
	READER_PREFS_STORAGE_KEY,
	readerPrefsClasses,
	resolveParserEndpoint,
	type BuiltinParserProviderId,
	type DocumentParseOptions,
	type LibraryChapter,
	type LibraryCourse,
	type LibraryDocument,
	type LibraryFigure,
	type LibraryParseJob,
	type LibraryParserSettings,
	type LibrarySearchHit,
	type MergeReport,
	type ParseJobState,
	type ReaderFontSize,
	type ReaderLineHeight,
	type ReaderPrefs,
} from "@/src/core";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { HandoffBanner } from "@/components/handoff-banner";
import { SidebarToggle } from "@/components/sidebar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const ACTIVE_STATES = new Set<ParseJobState>([
	"queued_upload",
	"uploading",
	"queued_parse",
	"parsing",
	"downloading",
	"indexing",
]);

const JOB_STATE_LABEL: Record<ParseJobState, string> = {
	queued_upload: "等待上传",
	uploading: "正在上传",
	queued_parse: "等待解析",
	parsing: "正在解析",
	downloading: "下载结果",
	indexing: "建立索引",
	completed: "已完成",
	failed: "失败",
	cancelled: "已取消",
};

const DOC_STATUS_BADGE: Record<LibraryDocument["parseStatus"], { label: string; cls: string }> = {
	unparsed: { label: "未解析", cls: "bg-muted text-muted-foreground" },
	queued: { label: "排队中", cls: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
	parsing: { label: "解析中", cls: "bg-blue-500/15 text-blue-600 dark:text-blue-400" },
	parsed: { label: "已解析", cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
	failed: { label: "失败", cls: "bg-destructive/15 text-destructive" },
};

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Upload a large file via Android chunked streaming API (8 MiB chunks) to avoid RAM spikes. */
async function uploadLargeFileChunked(file: File): Promise<string> {
	const CHUNK = 8 * 1024 * 1024;
	const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK));
	let savedPath = "";
	for (let i = 0; i < totalChunks; i++) {
		const slice = file.slice(i * CHUNK, Math.min(file.size, (i + 1) * CHUNK));
		const res = await fetch("/api/android/attachments", {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-LH-Upload-Id": uploadId,
				"X-LH-File-Name": encodeURIComponent(file.name),
				"X-LH-Chunk-Index": String(i),
				"X-LH-Chunk-Total": String(totalChunks),
			},
			body: slice,
		});
		const data = (await res.json().catch(() => ({}))) as { done?: boolean; path?: string; error?: string };
		if (!res.ok) {
			throw new Error(data.error || `分片上传失败 (${res.status})`);
		}
		if (data.done && typeof data.path === "string") {
			savedPath = data.path;
		}
	}
	if (!savedPath) throw new Error("分片上传未返回文件路径");
	return savedPath;
}

interface PendingConsentBatch {
	docs: LibraryDocument[];
	options: DocumentParseOptions;
	forceReparse: boolean;
	endpoint: string | null;
}

interface LinkedLearningPathNodeClient {
	pathId: string;
	pathTitle: string;
	nodeId: string;
	nodeTitle: string;
	nodeType: string;
	progression: string;
	progressionState: "unstarted" | "learning" | "mastered";
	chapter?: string;
	pages?: string;
	pageNo?: number | null;
	chapterId: string | null;
}

interface LearningPathLinksClient {
	pluginInstalled: boolean;
	totalPaths: number;
	linkedNodes: LinkedLearningPathNodeClient[];
}

interface DocDetailState {
	document: LibraryDocument;
	chapters: LibraryChapter[];
	figures: LibraryFigure[];
	jobs: LibraryParseJob[];
	markdown: string | null;
	originalAvailable: boolean;
	isPdf: boolean;
	mergeReport?: MergeReport | null;
}

interface LightboxImage {
	src: string;
	caption?: string;
	pageNo?: number | null;
	figureId?: string;
}

type ConfirmActionState =
	| { kind: "delete_single"; doc: LibraryDocument }
	| { kind: "delete_batch"; docs: LibraryDocument[] }
	| { kind: "purge_original"; doc: LibraryDocument };

function isDocOriginalPurged(doc: LibraryDocument, originalAvailable?: boolean): boolean {
	const meta = doc.sourceMeta as (LibraryDocument["sourceMeta"] & { originalPurged?: boolean }) | undefined;
	if (meta?.originalPurged) return true;
	if (typeof originalAvailable === "boolean" && !originalAvailable) return true;
	return false;
}

const MAX_READER_SLICE_CHARS = 40_000;
const FALLBACK_CHUNK_CHARS = 12_000;
const LP_VISIT_HISTORY_KEY = "lh:library:lp-visit-history";

function recordLearningPathVisit(entry: {
	pathId: string;
	nodeId?: string;
	docId?: string;
	courseId?: string | null;
}): void {
	if (!entry.pathId || typeof window === "undefined") return;
	try {
		const raw = localStorage.getItem(LP_VISIT_HISTORY_KEY);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		const list = Array.isArray(parsed)
			? parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
			: [];
		const next = list.filter(
			(item) => !(item.pathId === entry.pathId && (item.nodeId ?? "") === (entry.nodeId ?? "")),
		);
		next.unshift({
			pathId: entry.pathId,
			...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
			...(entry.docId ? { docId: entry.docId } : {}),
			...(entry.courseId ? { courseId: entry.courseId } : {}),
			visitedAt: Date.now(),
		});
		localStorage.setItem(LP_VISIT_HISTORY_KEY, JSON.stringify(next.slice(0, 100)));
	} catch {
		// Ignore quota/storage errors.
	}
}

export function LibraryView() {
	const router = useRouter();
	const settingsDialog = useSettingsDialog();
	const [courses, setCourses] = useState<LibraryCourse[]>([]);
	const [documents, setDocuments] = useState<LibraryDocument[]>([]);
	const [jobs, setJobs] = useState<LibraryParseJob[]>([]);
	const [parserSettings, setParserSettings] = useState<LibraryParserSettings>({ ...DEFAULT_LIBRARY_PARSER_SETTINGS });

	const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null); // null = all, "__unfiled__" = unfiled
	const [selectedFolder, setSelectedFolder] = useState<string | null>(null); // null = all, "__root__" = no folder
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const [classifyOpen, setClassifyOpen] = useState(false);
	const [classifyCourseId, setClassifyCourseId] = useState<string>("__unfiled__");
	const [classifyNewCourse, setClassifyNewCourse] = useState("");
	const [classifyFolder, setClassifyFolder] = useState("");
	const [classifying, setClassifying] = useState(false);
	const [activeDocId, setActiveDocId] = useState<string | null>(null);
	const [docDetail, setDocDetail] = useState<DocDetailState | null>(null);
	const [detailTab, setDetailTab] = useState<"markdown" | "outline" | "figures" | "paths" | "jobs">("markdown");
	const [lpLinks, setLpLinks] = useState<LearningPathLinksClient | null>(null);
	const [compareOpen, setCompareOpen] = useState<boolean>(() => {
		if (typeof window === "undefined") return false;
		try { return localStorage.getItem("lh:library-compare-open") === "1"; } catch { return false; }
	});
	const [comparePage, setComparePage] = useState(1);
	const [detailWide, setDetailWide] = useState(false);
	const [storageOpen, setStorageOpen] = useState(false);
	const [syncOpen, setSyncOpen] = useState(false);
	const [courseImportOpen, setCourseImportOpen] = useState(false);
	const [renamingDoc, setRenamingDoc] = useState<{ id: string; title: string } | null>(null);
	const [renamingBusy, setRenamingBusy] = useState(false);

	const [searchQuery, setSearchQuery] = useState("");
	const [searchHits, setSearchHits] = useState<LibrarySearchHit[] | null>(null);
	const [searching, setSearching] = useState(false);

	const [newCourseName, setNewCourseName] = useState("");
	const [addingCourse, setAddingCourse] = useState(false);
	const [importing, setImporting] = useState(false);
	const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
	const [consentBatch, setConsentBatch] = useState<PendingConsentBatch | null>(null);
	const [parseProviderOverride, setParseProviderOverride] = useState<BuiltinParserProviderId | "">("");
	const [showMobileCourseInput, setShowMobileCourseInput] = useState(false);
	const [showMobileJobs, setShowMobileJobs] = useState(false);
	const [activeChapterIdx, setActiveChapterIdx] = useState(0);
	const [fallbackChunkIdx, setFallbackChunkIdx] = useState(0);
	const [moreMenuOpen, setMoreMenuOpen] = useState(false);
	const [importMenuOpen, setImportMenuOpen] = useState(false);
	const [manageMenuOpen, setManageMenuOpen] = useState(false);
	const [batchMode, setBatchMode] = useState(false);
	const [confirmAction, setConfirmAction] = useState<ConfirmActionState | null>(null);
	const [deleteScope, setDeleteScope] = useState<"local_only" | "all_devices">("local_only");
	const [confirmBusy, setConfirmBusy] = useState(false);
	const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
	const [planningLp, setPlanningLp] = useState(false);

	// Deep reading enhancements: typography prefs, in-page search, scroll progress, AI companion
	const [readerPrefs, setReaderPrefs] = useState<ReaderPrefs>(() => {
		if (typeof window === "undefined") return { ...DEFAULT_READER_PREFS };
		try {
			return parseReaderPrefs(localStorage.getItem(READER_PREFS_STORAGE_KEY));
		} catch {
			return { ...DEFAULT_READER_PREFS };
		}
	});
	const [typographyOpen, setTypographyOpen] = useState(false);
	const [inPageSearchOpen, setInPageSearchOpen] = useState(false);
	const [inPageSearchQuery, setInPageSearchQuery] = useState("");
	const [inPageMatchCount, setInPageMatchCount] = useState(0);
	const [inPageActiveMatch, setInPageActiveMatch] = useState(0);
	const [readProgress, setReadProgress] = useState(0);
	const [companionOpen, setCompanionOpen] = useState(false);
	const [companionPendingPrompt, setCompanionPendingPrompt] = useState<TextbookCompanionPrompt | null>(null);

	const moreMenuRef = useRef<HTMLDivElement>(null);
	const importMenuRef = useRef<HTMLDivElement>(null);
	const manageMenuRef = useRef<HTMLDivElement>(null);
	const typographyRef = useRef<HTMLDivElement>(null);
	const inPageSearchInputRef = useRef<HTMLInputElement>(null);
	const companionPromptSeqRef = useRef(0);
	const detailScrollRef = useRef<HTMLDivElement>(null);
	const readingMigrationAttemptedRef = useRef(false);
	const readingSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingJumpRef = useRef<{ docId: string; pageNo: number; chapter?: string; openCompare?: boolean } | null>(null);
	const restoredDocIdRef = useRef<string | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const zipInputRef = useRef<HTMLInputElement>(null);
	const folderInputRef = useRef<HTMLInputElement>(null);

	const hasActiveJobs = useMemo(() => jobs.some((j) => ACTIVE_STATES.has(j.state)), [jobs]);

	const fetchLibrary = useCallback(async () => {
		try {
			const qs = new URLSearchParams();
			if (selectedCourseId) qs.set("courseId", selectedCourseId);
			const res = await fetch(`/api/library/documents?${qs.toString()}`, { cache: "no-store" });
			if (!res.ok) {
				const err = (await res.json().catch(() => ({}))) as { error?: string };
				setNotice({ kind: "err", text: err.error || `加载资料库失败 (HTTP ${res.status})` });
				return;
			}
			const data = (await res.json()) as {
				courses: LibraryCourse[];
				documents: LibraryDocument[];
				jobs: LibraryParseJob[];
			};
			setCourses(data.courses);
			setDocuments(data.documents);
			setJobs(data.jobs);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "加载资料库失败" });
		}
	}, [selectedCourseId]);

	const fetchSettings = useCallback(async () => {
		const res = await fetch("/api/library/settings", { cache: "no-store" });
		if (!res.ok) return;
		const data = (await res.json()) as { settings: LibraryParserSettings };
		setParserSettings(data.settings);
	}, []);

	const fetchDocDetail = useCallback(async (docId: string) => {
		const res = await fetch(`/api/library/documents/${encodeURIComponent(docId)}?includeMarkdown=1`, { cache: "no-store" });
		if (!res.ok) return;
		const data = (await res.json()) as DocDetailState;
		setDocDetail(data);
	}, []);

	useEffect(() => {
		void fetchLibrary();
		void fetchSettings();
	}, [fetchLibrary, fetchSettings]);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const qs = new URLSearchParams(window.location.search);
		const courseId = qs.get("courseId")?.trim();
		if (courseId) {
			setSelectedCourseId(courseId);
		}
		const docId = qs.get("docId")?.trim();
		if (!docId) return;
		const rawPage = qs.get("page");
		const parsedPage = rawPage ? Number.parseInt(rawPage, 10) : NaN;
		const pageNo = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
		const chapter = qs.get("chapter")?.trim() || undefined;
		pendingJumpRef.current = {
			docId,
			pageNo,
			chapter,
			openCompare: Number.isFinite(parsedPage) && parsedPage >= 1,
		};
		setActiveDocId(docId);
		setDetailTab("markdown");
	}, []);

	useEffect(() => {
		setActiveChapterIdx(0);
		setFallbackChunkIdx(0);
		setMoreMenuOpen(false);
		setTypographyOpen(false);
		setInPageSearchOpen(false);
		setInPageSearchQuery("");
		setInPageMatchCount(0);
		setInPageActiveMatch(0);
		setReadProgress(0);
		setCompanionPendingPrompt(null);
		setLpLinks(null);
		restoredDocIdRef.current = null;
		if (activeDocId) {
			void fetchDocDetail(activeDocId);
			void fetch(`/api/library/documents/${encodeURIComponent(activeDocId)}/learning-path?linksOnly=1`, { cache: "no-store" })
				.then((r) => (r.ok ? r.json() : null))
				.then((d: { links?: LearningPathLinksClient } | null) => {
					if (d?.links) setLpLinks(d.links);
				})
				.catch(() => {});
		} else {
			setDocDetail(null);
			setCompanionOpen(false);
		}
	}, [activeDocId, fetchDocDetail]);

	useEffect(() => {
		try {
			localStorage.setItem(READER_PREFS_STORAGE_KEY, JSON.stringify(readerPrefs));
		} catch {}
	}, [readerPrefs]);

	useEffect(() => {
		setInPageActiveMatch(0);
		setReadProgress(0);
	}, [activeChapterIdx, fallbackChunkIdx, detailTab]);

	useEffect(() => {
		if (!typographyOpen) return;
		const onDown = (e: PointerEvent) => {
			if (typographyRef.current && !typographyRef.current.contains(e.target as Node)) {
				setTypographyOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setTypographyOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [typographyOpen]);

	useEffect(() => {
		if (!importMenuOpen) return;
		const onDown = (e: PointerEvent) => {
			if (importMenuRef.current && !importMenuRef.current.contains(e.target as Node)) {
				setImportMenuOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setImportMenuOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [importMenuOpen]);

	useEffect(() => {
		if (!manageMenuOpen) return;
		const onDown = (e: PointerEvent) => {
			if (manageMenuRef.current && !manageMenuRef.current.contains(e.target as Node)) {
				setManageMenuOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setManageMenuOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [manageMenuOpen]);

	useEffect(() => {
		if (!confirmAction) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !confirmBusy) setConfirmAction(null);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [confirmAction, confirmBusy]);

	useEffect(() => {
		if (inPageSearchOpen) {
			inPageSearchInputRef.current?.focus();
		}
	}, [inPageSearchOpen]);

	useEffect(() => {
		if (!docDetail || docDetail.document.id !== activeDocId) return;
		const docId = docDetail.document.id;
		const pending = pendingJumpRef.current;
		if (pending && pending.docId === docId) {
			pendingJumpRef.current = null;
			restoredDocIdRef.current = docId;
			let chIdx = findChapterIndexForPage(docDetail.chapters, pending.pageNo);
			if (pending.chapter) {
				const needle = pending.chapter.toLowerCase();
				const byTitle = docDetail.chapters.findIndex((c) => c.title.toLowerCase().includes(needle) || needle.includes(c.title.toLowerCase()));
				if (byTitle >= 0) chIdx = byTitle;
			}
			setActiveChapterIdx(chIdx);
			setComparePage(Math.max(1, pending.pageNo));
			if (pending.openCompare && docDetail.isPdf && docDetail.originalAvailable) {
				setCompareOpen(true);
				setNotice({ kind: "ok", text: `已定位到《${docDetail.document.title}》第 ${pending.pageNo} 页` });
			}
			return;
		}
		if (restoredDocIdRef.current === docId) return;
		restoredDocIdRef.current = docId;
		try {
			const raw = localStorage.getItem(`lh:library-progress:${docId}`);
			if (!raw) return;
			const saved = JSON.parse(raw) as { chapterId?: string; chunkIdx?: number };
			if (saved.chapterId && docDetail.chapters.length > 0) {
				const idx = docDetail.chapters.findIndex((c) => c.id === saved.chapterId);
				if (idx >= 0) {
					setActiveChapterIdx(idx);
					const ch = docDetail.chapters[idx]!;
					if (ch.pageStart !== null) setComparePage(ch.pageStart);
					setNotice({ kind: "ok", text: `已恢复到上次阅读：${ch.title}` });
				}
			} else if (typeof saved.chunkIdx === "number" && saved.chunkIdx > 0) {
				setFallbackChunkIdx(saved.chunkIdx);
			}
		} catch {}
	}, [docDetail, activeDocId]);

	useEffect(() => {
		if (!docDetail || docDetail.document.id !== activeDocId) return;
		if (restoredDocIdRef.current !== docDetail.document.id) return;
		const ch = docDetail.chapters[activeChapterIdx];
		try {
			localStorage.setItem(
				`lh:library-progress:${docDetail.document.id}`,
				JSON.stringify({ chapterId: ch?.id, chunkIdx: fallbackChunkIdx }),
			);
		} catch {}
	}, [docDetail, activeDocId, activeChapterIdx, fallbackChunkIdx]);

	useEffect(() => {
		try { localStorage.setItem("lh:library-compare-open", compareOpen ? "1" : "0"); } catch {}
	}, [compareOpen]);

	useEffect(() => {
		if (!docDetail) return;
		const ch = docDetail.chapters[activeChapterIdx];
		if (ch?.pageStart !== null && ch?.pageStart !== undefined) {
			setComparePage(ch.pageStart);
		}
	}, [docDetail, activeChapterIdx]);

	useEffect(() => {
		const el = detailScrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const update = () => setDetailWide(el.clientWidth >= 900);
		update();
		const obs = new ResizeObserver(update);
		obs.observe(el);

	return () => obs.disconnect();
	}, [activeDocId]);

	useEffect(() => {
		if (!moreMenuOpen) return;
		const onDown = (e: PointerEvent) => {
			if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
				setMoreMenuOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMoreMenuOpen(false);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);

	return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [moreMenuOpen]);

	// Poll every 2s while parse jobs are active (pauses when tab/app is hidden).
	useEffect(() => {
		if (!hasActiveJobs) return;
		const tick = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			void fetchLibrary();
			if (activeDocId) void fetchDocDetail(activeDocId);
		};
		const timer = setInterval(tick, 2000);
		const onVis = () => {
			if (!document.hidden) tick();
		};
		document.addEventListener("visibilitychange", onVis);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVis);
		};
	}, [hasActiveJobs, activeDocId, fetchLibrary, fetchDocDetail]);

	useEffect(() => {
		if (!activeDocId) return;
		if (pendingJumpRef.current?.docId === activeDocId) return;
		try {
			const raw = localStorage.getItem("lh:library:reading-pos");
			if (!raw) return;
			const map = JSON.parse(raw) as Record<string, { chapterIdx?: number; chapterIndex?: number; chunkIdx?: number }>;
			const saved = map[activeDocId];
			if (!saved) return;
			const savedChapter = typeof saved.chapterIdx === "number" ? saved.chapterIdx : saved.chapterIndex;
			if (typeof savedChapter === "number" && savedChapter >= 0) {
				setActiveChapterIdx(savedChapter);
			}
			if (typeof saved.chunkIdx === "number" && saved.chunkIdx >= 0) {
				setFallbackChunkIdx(saved.chunkIdx);
			}
		} catch {
			// Ignore malformed localStorage.
		}
	}, [activeDocId]);

	useEffect(() => {
		if (!activeDocId) return;
		try {
			const raw = localStorage.getItem("lh:library:reading-pos");
			const map = raw
				? (JSON.parse(raw) as Record<
					string,
					{
						chapterIdx?: number;
						chapterIndex?: number;
						chunkIdx?: number;
						pageNo?: number;
						courseId?: string;
						updatedAt?: number;
					}
				>)
				: {};
			const activeDocCourseId =
				docDetail?.document.id === activeDocId
					? (docDetail.document.courseId ?? undefined)
					: (documents.find((d) => d.id === activeDocId)?.courseId ?? undefined);
			map[activeDocId] = {
				chapterIdx: activeChapterIdx,
				chapterIndex: activeChapterIdx,
				chunkIdx: fallbackChunkIdx,
				...(comparePage > 0 ? { pageNo: comparePage } : {}),
				...(activeDocCourseId ? { courseId: activeDocCourseId } : {}),
				updatedAt: Date.now(),
			};
			const keys = Object.keys(map);
			if (keys.length > 100) {
				keys.sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0));
				for (const k of keys.slice(0, keys.length - 100)) delete map[k];
			}
			localStorage.setItem("lh:library:reading-pos", JSON.stringify(map));
		} catch {
			// Ignore quota errors.
		}
	}, [activeDocId, activeChapterIdx, fallbackChunkIdx, comparePage, docDetail, documents]);

	// One-time migration of legacy localStorage reading positions into Sync 2.0 SQLite store
	useEffect(() => {
		if (readingMigrationAttemptedRef.current || documents.length === 0) return;
		try {
			if (localStorage.getItem("lh:sync:reading-migrated-v1") === "1") {
				readingMigrationAttemptedRef.current = true;
				return;
			}
			const raw = localStorage.getItem("lh:library:reading-pos");
			if (!raw) {
				localStorage.setItem("lh:sync:reading-migrated-v1", "1");
				readingMigrationAttemptedRef.current = true;
				return;
			}
			const map = JSON.parse(raw) as Record<
				string,
				{
					chapterIdx?: number;
					chapterIndex?: number;
					pageNo?: number;
					courseId?: string;
					updatedAt?: number;
				}
			>;
			const docById = new Map(documents.map((d) => [d.id, d]));
			const positions = Object.entries(map)
				.map(([docId, entry]) => {
					const doc = docById.get(docId);
					if (!doc?.sha256 || !entry) return null;
					const chapterIndex =
						typeof entry.chapterIdx === "number"
							? entry.chapterIdx
							: typeof entry.chapterIndex === "number"
								? entry.chapterIndex
								: undefined;
					return {
						docSha256: doc.sha256,
						docId: doc.id,
						docTitle: doc.title,
						courseId: entry.courseId ?? doc.courseId ?? null,
						pageNo: typeof entry.pageNo === "number" && entry.pageNo > 0 ? entry.pageNo : 1,
						...(typeof chapterIndex === "number" ? { chapterIndex } : {}),
						updatedAt:
							typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
								? new Date(entry.updatedAt).toISOString()
								: new Date().toISOString(),
					};
				})
				.filter((p): p is NonNullable<typeof p> => p !== null);

			readingMigrationAttemptedRef.current = true;
			if (positions.length === 0) {
				localStorage.setItem("lh:sync:reading-migrated-v1", "1");
				return;
			}
			void fetch("/api/sync/handoff", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "migrate_reading", positions }),
			})
				.then((res) => {
					if (res.ok) {
						try {
							localStorage.setItem("lh:sync:reading-migrated-v1", "1");
						} catch {
							// Ignore storage errors.
						}
					}
				})
				.catch(() => {});
		} catch {
			readingMigrationAttemptedRef.current = true;
		}
	}, [documents]);

	// Debounced (3s) Sync 2.0 reading position save when scroll/page/chapter settles
	useEffect(() => {
		if (!activeDocId) return;
		const activeDoc =
			docDetail?.document.id === activeDocId
				? docDetail.document
				: documents.find((d) => d.id === activeDocId);
		if (!activeDoc?.sha256) return;

		if (readingSyncTimerRef.current) {
			clearTimeout(readingSyncTimerRef.current);
		}
		const activeChapter =
			docDetail?.document.id === activeDocId ? docDetail.chapters[activeChapterIdx] : undefined;
		const pageNo =
			comparePage > 0
				? comparePage
				: typeof activeChapter?.pageStart === "number" && activeChapter.pageStart > 0
					? activeChapter.pageStart
					: 1;
		const anchorText = activeChapter?.title?.trim() || undefined;
		const scrollRatio =
			readProgress > 0 ? Math.min(1, Math.max(0, Number((readProgress / 100).toFixed(4)))) : undefined;

		const positionPayload = {
			docSha256: activeDoc.sha256,
			docId: activeDoc.id,
			docTitle: activeDoc.title,
			courseId: activeDoc.courseId ?? null,
			pageNo,
			chapterIndex: activeChapterIdx,
			...(typeof scrollRatio === "number" ? { scrollRatio } : {}),
			...(anchorText ? { anchorText } : {}),
			updatedAt: new Date().toISOString(),
		};

		// 翻页立即本地落盘（不依赖 3 秒防抖定时器）
		try {
			localStorage.setItem(`lh:reading:${activeDoc.id}`, JSON.stringify(positionPayload));
		} catch {
			// Ignore storage quota errors.
		}

		const flushNetworkSave = (keepalive = false) => {
			void fetch("/api/sync/handoff", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				keepalive,
				body: JSON.stringify({
					action: "save_reading",
					position: positionPayload,
				}),
			}).catch(() => {});
			void fetch("/api/lan/sync", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				keepalive,
				body: JSON.stringify({}),
			}).catch(() => {});
		};

		const onPageHide = () => flushNetworkSave(true);
		const onVisHide = () => {
			if (document.visibilityState === "hidden") {
				flushNetworkSave(true);
			}
		};
		window.addEventListener("pagehide", onPageHide);
		document.addEventListener("visibilitychange", onVisHide);

		readingSyncTimerRef.current = setTimeout(() => {
			flushNetworkSave(false);
		}, 3_000);

		return () => {
			window.removeEventListener("pagehide", onPageHide);
			document.removeEventListener("visibilitychange", onVisHide);
			if (readingSyncTimerRef.current) {
				clearTimeout(readingSyncTimerRef.current);
			}
		};
	}, [activeDocId, activeChapterIdx, comparePage, readProgress, docDetail, documents]);

	useEffect(() => {
		setDeleteScope("local_only");
	}, [confirmAction]);

	// Wire layered Android system Back gesture: Lightbox -> Popovers/Search/Companion -> Modals -> Full-screen doc preview -> Search hits.
	useEffect(() => {
		const win = window as Window & { __lhHandleAndroidBack?: () => boolean };
		const handler = () => {
			if (lightbox) { setLightbox(null); return true; }
			if (confirmAction) { if (!confirmBusy) setConfirmAction(null); return true; }
			if (typographyOpen) { setTypographyOpen(false); return true; }
			if (inPageSearchOpen) { setInPageSearchOpen(false); setInPageSearchQuery(""); return true; }
			if (companionOpen) { setCompanionOpen(false); return true; }
			if (storageOpen) { setStorageOpen(false); return true; }
			if (syncOpen) { setSyncOpen(false); return true; }
			if (importMenuOpen) { setImportMenuOpen(false); return true; }
			if (manageMenuOpen) { setManageMenuOpen(false); return true; }
			if (moreMenuOpen) { setMoreMenuOpen(false); return true; }
			if (consentBatch) { setConsentBatch(null); return true; }
			if (showMobileJobs) { setShowMobileJobs(false); return true; }
			if (activeDocId) { setActiveDocId(null); return true; }
			if (searchHits !== null) { setSearchHits(null); setSearchQuery(""); return true; }
			return false;
		};
		win.__lhHandleAndroidBack = handler;

	return () => {
			if (win.__lhHandleAndroidBack === handler) delete win.__lhHandleAndroidBack;
		};
	}, [lightbox, confirmAction, confirmBusy, typographyOpen, inPageSearchOpen, companionOpen, storageOpen, syncOpen, importMenuOpen, manageMenuOpen, moreMenuOpen, consentBatch, showMobileJobs, activeDocId, searchHits]);

	const openLightbox = (img: LightboxImage) => {
		setLightbox(img);
	};

	const readerClassName = useMemo(() => readerPrefsClasses(readerPrefs), [readerPrefs]);

	const companionContext = useMemo<TextbookCompanionContext | null>(() => {
		if (!docDetail) return null;
		const ch = docDetail.chapters[activeChapterIdx];
		return {
			docId: docDetail.document.id,
			docTitle: docDetail.document.title,
			chapterTitle: ch?.title,
			pageNo: ch?.pageStart ?? undefined,
		};
	}, [docDetail, activeChapterIdx]);

	const askCompanion = useCallback(
		(text: string, opts?: { imageUrl?: string; imageAlt?: string }) => {
			companionPromptSeqRef.current += 1;
			setCompanionPendingPrompt({
				id: companionPromptSeqRef.current,
				text,
				imageUrl: opts?.imageUrl,
				imageAlt: opts?.imageAlt,
			});
			setCompanionOpen(true);
		},
		[],
	);

	const stepInPageMatch = useCallback(
		(delta: number) => {
			if (inPageMatchCount <= 0) return;
			setInPageActiveMatch((prev) => ((prev + delta) % inPageMatchCount + inPageMatchCount) % inPageMatchCount);
		},
		[inPageMatchCount],
	);

	const handleMatchCountChange = useCallback((count: number) => {
		setInPageMatchCount(count);
		setInPageActiveMatch((prev) => (count <= 0 ? 0 : Math.min(prev, count - 1)));
	}, []);

	const startTeachingWithPrompt = (prompt: string) => {
		try {
			sessionStorage.setItem("lh:library-prefill-prompt", prompt);
		} catch {}
		router.push("/chat/new");
	};

	const promptForDocument = (doc: LibraryDocument) =>
		`请结合课程资料库中的教材《${doc.title}》（docId: ${doc.id}）为我安排本节课的教学，先调用 get_document_outline 查看目录，再按需读取相关章节。`;

	const promptForChapter = (doc: LibraryDocument, ch: LibraryChapter) =>
		`请基于教材《${doc.title}》（docId: ${doc.id}）的章节「${ch.title}」（chapterId: ${ch.id}${ch.pageStart !== null ? `, PDF P.${ch.pageStart}` : ""}）为我讲解核心概念，请调用 read_section 按需读取该章节内容。`;

	const promptForPractice = (doc: LibraryDocument, ch: LibraryChapter) =>
		`请基于教材《${doc.title}》（docId: ${doc.id}）章节「${ch.title}」（chapterId: ${ch.id}${ch.pageStart !== null ? `, PDF P.${ch.pageStart}` : ""}）为我出 5 道由浅入深的练习题（可含选择、填空、简答或计算），请先调用 read_section 读取该章节内容，然后一次只出一题，等我作答后再批改讲解并出下一题。`;

	const promptForLpNode = (doc: LibraryDocument, node: LinkedLearningPathNodeClient, mode: "teach" | "practice") => {
		const loc = [node.chapter ? `章节「${node.chapter}」` : "", node.pages ? `P.${node.pages}` : ""].filter(Boolean).join(" ");
		if (mode === "practice") {
			return `请结合学习路径「${node.pathTitle}」的节点「${node.nodeTitle}」（nodeId: ${node.nodeId}），基于教材《${doc.title}》（docId: ${doc.id}）${loc ? `的${loc}` : ""}为我出 5 道由浅入深的练习题，一次只出一题，等我作答后再批改讲解并出下一题。`;
		}
		return `请结合学习路径「${node.pathTitle}」的节点「${node.nodeTitle}」（nodeId: ${node.nodeId}），基于教材《${doc.title}》（docId: ${doc.id}）${loc ? `的${loc}` : ""}为我讲解，按需调用 read_section / read_page。`;
	};

	const promptForFigure = (doc: LibraryDocument, fig: { caption?: string; figureId?: string; pageNo?: number | null }) =>
		`请查看教材《${doc.title}》（docId: ${doc.id}）中的图表${fig.caption ? `「${fig.caption}」` : ""}${fig.figureId || fig.pageNo ? `（${[fig.figureId ? `figureId: ${fig.figureId}` : "", fig.pageNo ? `PDF P.${fig.pageNo}` : ""].filter(Boolean).join(", ")}）` : ""}，请调用 ${fig.figureId ? "read_figure（必要时 read_page visualFallback=true）" : "read_page（必要时 visualFallback=true）"}结合原图为我详细讲解。`;

	const effectiveCourseId = selectedCourseId && selectedCourseId !== "__unfiled__" ? selectedCourseId : null;
	const studyHref =
		effectiveCourseId && effectiveCourseId !== "all" && effectiveCourseId !== "uncategorized"
			? `/library/study?courseId=${encodeURIComponent(effectiveCourseId)}`
			: "/library/study";

	const handleCreateCourse = async () => {
		const name = newCourseName.trim();
		if (!name) return;
		setAddingCourse(true);
		try {
			const res = await fetch("/api/library/courses", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name }),
			});
			const data = (await res.json()) as { course?: LibraryCourse; error?: string };
			if (!res.ok) throw new Error(data.error || "创建课程失败");
			setNewCourseName("");
			await fetchLibrary();
			if (data.course) setSelectedCourseId(data.course.id);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "创建课程失败" });
		} finally {
			setAddingCourse(false);
		}
	};

	const handleDeleteCourse = async (courseId: string) => {
		const res = await fetch(`/api/library/courses/${encodeURIComponent(courseId)}`, { method: "DELETE" });
		if (res.ok) {
			if (selectedCourseId === courseId) setSelectedCourseId(null);
			await fetchLibrary();
		}
	};

	const importFiles = async (fileList: FileList | File[], autoParseZip = true) => {
		const files = Array.from(fileList);
		if (files.length === 0) return;
		setImporting(true);
		setNotice(null);
		try {
			const isAndroidHost = typeof window !== "undefined" && Boolean((window as unknown as { lhAndroidSaveText?: unknown }).lhAndroidSaveText);
			const largeFiles = files.filter((f) => isAndroidHost || f.size > 12 * 1024 * 1024);
			const smallFiles = files.filter((f) => !largeFiles.includes(f));
			let totalImported = 0;

			// 1. Stream large files (or Android files) via 8 MiB chunked endpoint first.
			if (largeFiles.length > 0) {
				const staged: Array<{ path: string; relativePath?: string }> = [];
				for (const f of largeFiles) {
					const savedPath = await uploadLargeFileChunked(f);
					const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || undefined;
					staged.push({ path: savedPath, relativePath: rel });
				}
				const res = await fetch("/api/library/documents", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						paths: staged,
						courseId: effectiveCourseId,
						origin: "upload",
						autoParseZip,
					}),
				});
				const data = (await res.json()) as { documents?: LibraryDocument[]; error?: string };
				if (!res.ok) throw new Error(data.error || "导入文件失败");
				totalImported += data.documents?.length ?? 0;
			}

			// 2. Upload smaller files via standard multipart.
			if (smallFiles.length > 0) {
				const form = new FormData();
				if (effectiveCourseId) form.append("courseId", effectiveCourseId);
				form.append("autoParseZip", String(autoParseZip));
				for (const f of smallFiles) {
					form.append("files", f);
					const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || "";
					form.append("relativePaths", rel);
				}
				const res = await fetch("/api/library/documents", { method: "POST", body: form });
				const data = (await res.json()) as { documents?: LibraryDocument[]; error?: string };
				if (!res.ok) throw new Error(data.error || "导入文件失败");
				totalImported += data.documents?.length ?? 0;
			}

			await fetchLibrary();
			setNotice({ kind: "ok", text: `已成功导入 ${totalImported} 份资料` });
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "导入失败" });
		} finally {
			setImporting(false);
		}
	};

	const handleImportFolder = async () => {
		const win = window as unknown as {
			lhAndroidPickFolder?: () => Promise<string | null>;
		};
		if (typeof win.lhAndroidPickFolder === "function") {
			// Reuse Android SAF folder importer (returns Promise<string | null> to profile/workspace/<dir>)!
			setImporting(true);
			setNotice(null);
			try {
				const pickedDir = await win.lhAndroidPickFolder();
				if (!pickedDir) { setImporting(false); return; }
				const importRes = await fetch("/api/library/documents", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						directory: pickedDir,
						courseId: effectiveCourseId,
						origin: "folder",
						autoParseZip: true,
					}),
				});
				const imported = (await importRes.json()) as { documents?: LibraryDocument[]; error?: string };
				if (!importRes.ok) throw new Error(imported.error || "导入文件夹失败");
				const count = imported.documents?.length ?? 0;
				await fetchLibrary();
				setNotice(
					count > 0
						? { kind: "ok", text: `已从文件夹导入 ${count} 份资料` }
						: { kind: "err", text: "所选文件夹中没有可导入的文件" },
				);
			} catch (e) {
				setNotice({ kind: "err", text: e instanceof Error ? e.message : "文件夹导入失败" });
			} finally {
				setImporting(false);
			}
			return;
		}
		folderInputRef.current?.click();
	};

	const buildParseOptions = (providerOverride?: BuiltinParserProviderId): DocumentParseOptions => ({
		provider: providerOverride || parseProviderOverride || parserSettings.defaultProvider,
		modelVersion: parserSettings.modelVersion,
		isOcr: parserSettings.isOcr,
		enableFormula: parserSettings.enableFormula,
		enableTable: parserSettings.enableTable,
		language: parserSettings.language,
		customBaseUrl: parserSettings.customBaseUrl,
		customProtocol: parserSettings.customProtocol,
		splitMaxPages: parserSettings.splitMaxPages,
		splitConcurrency: parserSettings.splitConcurrency,
	});

	const executeParseBatch = async (
		docs: LibraryDocument[],
		options: DocumentParseOptions,
		userConsented: boolean,
		forceReparse: boolean,
	) => {
		setNotice(null);
		let started = 0;
		let cacheHits = 0;
		const errors: string[] = [];
		for (const doc of docs) {
			const res = await fetch(`/api/library/documents/${encodeURIComponent(doc.id)}/parse`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ options, userConsented, forceReparse }),
			});
			const data = (await res.json()) as { cacheHit?: boolean; error?: string };
			if (!res.ok) {
				errors.push(`${doc.title}: ${data.error || "启动失败"}`);
			} else {
				started++;
				if (data.cacheHit) cacheHits++;
			}
		}
		await fetchLibrary();
		if (activeDocId) await fetchDocDetail(activeDocId);
		if (errors.length > 0) {
			setNotice({ kind: "err", text: errors[0]! });
		} else {
			setNotice({
				kind: "ok",
				text: cacheHits > 0
					? `已处理 ${started} 份资料（其中 ${cacheHits} 份命中缓存免重复解析）`
					: `已提交 ${started} 个解析任务`,
			});
		}
	};

	const requestParseDocs = (docs: LibraryDocument[], forceReparse = false, providerOverride?: BuiltinParserProviderId) => {
		if (docs.length === 0) return;
		const options = buildParseOptions(providerOverride);
		if (isRemoteParserProvider(options.provider)) {
			// Mandatory privacy confirmation before uploading to any third-party / remote MinerU server!
			setConsentBatch({
				docs,
				options,
				forceReparse,
				endpoint: resolveParserEndpoint(options),
			});
			return;
		}
		void executeParseBatch(docs, options, false, forceReparse);
	};

	const handleJobAction = async (jobId: string, action: "cancel" | "retry") => {
		const res = await fetch(`/api/library/jobs/${encodeURIComponent(jobId)}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action }),
		});
		if (res.ok) {
			await fetchLibrary();
			if (activeDocId) await fetchDocDetail(activeDocId);
		}
	};

	const handleDeleteDocs = async (ids: string[], scope: "local_only" | "all_devices" = "local_only") => {
		for (const id of ids) {
			const res = await fetch(
				`/api/library/documents/${encodeURIComponent(id)}?scope=${encodeURIComponent(scope)}`,
				{ method: "DELETE" },
			);
			if (!res.ok) {
				const err = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(err.error || `删除失败 (HTTP ${res.status})`);
			}
		}
		setSelectedIds((prev) => {
			const next = new Set(prev);
			for (const id of ids) next.delete(id);
			return next;
		});
		if (activeDocId && ids.includes(activeDocId)) setActiveDocId(null);
		await fetchLibrary();
	};

	const handlePurgeOriginalPdf = async (doc: LibraryDocument) => {
		const res = await fetch("/api/library/storage/cleanup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "purge_parsed_originals", docId: doc.id }),
		});
		const data = (await res.json().catch(() => ({}))) as {
			error?: string;
			freedBytes?: number;
		};
		if (!res.ok) {
			throw new Error(data.error || `清理原 PDF 失败 (HTTP ${res.status})`);
		}
		if (activeDocId === doc.id) {
			setCompareOpen(false);
		}
		await fetchLibrary();
		if (activeDocId === doc.id) {
			await fetchDocDetail(doc.id);
		}
		const freed = typeof data.freedBytes === "number" && data.freedBytes > 0 ? data.freedBytes : doc.sizeBytes;
		setNotice({
			kind: "ok",
			text: `已清理《${doc.title}》原 PDF，释放约 ${formatBytes(freed)}（解析内容完好）`,
		});
	};

	const executeConfirmAction = async () => {
		if (!confirmAction || confirmBusy) return;
		setConfirmBusy(true);
		setNotice(null);
		try {
			if (confirmAction.kind === "delete_single") {
				await handleDeleteDocs([confirmAction.doc.id], deleteScope);
				setNotice({
					kind: "ok",
					text:
						deleteScope === "all_devices"
							? `已从所有设备删除《${confirmAction.doc.title}》`
							: `已从本机移除《${confirmAction.doc.title}》（下次同步不再拉回）`,
				});
			} else if (confirmAction.kind === "delete_batch") {
				const count = confirmAction.docs.length;
				await handleDeleteDocs(
					confirmAction.docs.map((d) => d.id),
					deleteScope,
				);
				setBatchMode(false);
				setNotice({
					kind: "ok",
					text:
						deleteScope === "all_devices"
							? `已从所有设备删除 ${count} 份资料`
							: `已从本机移除 ${count} 份资料（下次同步不再拉回）`,
				});
			} else if (confirmAction.kind === "purge_original") {
				await handlePurgeOriginalPdf(confirmAction.doc);
			}
			setConfirmAction(null);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "操作失败" });
			setConfirmAction(null);
		} finally {
			setConfirmBusy(false);
		}
	};

	const handlePlanWithLearningPaths = async (doc: LibraryDocument) => {
		setPlanningLp(true);
		setNotice(null);
		try {
			const res = await fetch(`/api/library/documents/${encodeURIComponent(doc.id)}/learning-path`, {
				method: "POST",
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				pluginUrl?: string;
				error?: string;
			};
			if (!res.ok || !data.pluginUrl) {
				throw new Error(data.error || "发送大纲包到 Learning Paths 失败");
			}
			router.push(data.pluginUrl);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "发送大纲包到 Learning Paths 失败" });
		} finally {
			setPlanningLp(false);
		}
	};

	const handleSearch = async () => {
		const q = searchQuery.trim();
		if (!q) { setSearchHits(null); return; }
		setSearching(true);
		try {
			const qs = new URLSearchParams({ q, limit: "25" });
			if (effectiveCourseId) qs.set("courseId", effectiveCourseId);
			const res = await fetch(`/api/library/search?${qs.toString()}`, { cache: "no-store" });
			if (res.ok) {
				const data = (await res.json()) as { hits: LibrarySearchHit[] };
				setSearchHits(data.hits);
			}
		} finally {
			setSearching(false);
		}
	};

	const toggleSelect = (id: string) => {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const availableFolders = useMemo(() => {
		const set = new Set<string>();
		for (const d of documents) {
			if (d.folder) set.add(d.folder);
		}
		return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
	}, [documents]);

	const hasRootDocs = useMemo(
		() => documents.some((d) => !d.folder),
		[documents],
	);

	const visibleDocuments = useMemo(() => {
		if (selectedFolder === null) return documents;
		if (selectedFolder === "__root__") return documents.filter((d) => !d.folder);
		return documents.filter((d) => d.folder === selectedFolder);
	}, [documents, selectedFolder]);

	const selectedDocs = useMemo(
		() => visibleDocuments.filter((d) => selectedIds.has(d.id)),
		[visibleDocuments, selectedIds],
	);

	const allVisibleSelected = visibleDocuments.length > 0 && selectedDocs.length === visibleDocuments.length;

	const selectCourseTab = (courseId: string | null) => {
		setSelectedCourseId(courseId);
		setSelectedFolder(null);
		setSelectedIds(new Set());
	};

	const toggleSelectAllVisible = () => {
		if (allVisibleSelected) {
			setSelectedIds(new Set());
			return;
		}
		setSelectedIds(new Set(visibleDocuments.map((d) => d.id)));
	};

	const openClassifyModal = () => {
		if (selectedDocs.length === 0) return;
		const uniqueCourses = new Set(selectedDocs.map((d) => d.courseId ?? "__unfiled__"));
		const uniqueFolders = new Set(selectedDocs.map((d) => d.folder));
		setClassifyCourseId(
			uniqueCourses.size === 1
				? ([...uniqueCourses][0] ?? "__unfiled__")
				: (effectiveCourseId ?? "__unfiled__"),
		);
		setClassifyNewCourse("");
		setClassifyFolder(
			uniqueFolders.size === 1
				? ([...uniqueFolders][0] ?? "")
				: (selectedFolder && selectedFolder !== "__root__" ? selectedFolder : ""),
		);
		setClassifyOpen(true);
	};

	const handleBatchClassify = async () => {
		if (selectedDocs.length === 0) return;
		const isNewCourse = classifyCourseId === "__new__";
		const newCourseName = isNewCourse ? classifyNewCourse.trim() : "";
		if (isNewCourse && !newCourseName) {
			setNotice({ kind: "err", text: "请输入要新建的课程名称" });
			return;
		}
		setClassifying(true);
		try {
			const res = await fetch("/api/library/documents", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					docIds: selectedDocs.map((d) => d.id),
					...(isNewCourse
						? { newCourseName }
						: { courseId: classifyCourseId === "__unfiled__" ? null : classifyCourseId }),
					folder: classifyFolder.trim(),
				}),
			});
			const data = (await res.json()) as {
				updatedCount?: number;
				course?: LibraryCourse;
				error?: string;
			};
			if (!res.ok) throw new Error(data.error || "批量归类失败");
			const targetCourseLabel = isNewCourse
				? newCourseName
				: classifyCourseId === "__unfiled__"
					? "未分类"
					: (courses.find((c) => c.id === classifyCourseId)?.name ?? "目标课程");
			const cleanFolder = classifyFolder.trim().replace(/^\/+|\/+$/g, "");
			const destText = cleanFolder ? `${targetCourseLabel} / ${cleanFolder}` : targetCourseLabel;
			setClassifyOpen(false);
			setSelectedIds(new Set());
			setNotice({
				kind: "ok",
				text: `已将 ${data.updatedCount ?? selectedDocs.length} 份资料归类至「${destText}」`,
			});
			await fetchLibrary();
			if (activeDocId && selectedDocs.some((d) => d.id === activeDocId)) {
				void fetchDocDetail(activeDocId);
			}
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "批量归类失败" });
		} finally {
			setClassifying(false);
		}
	};

	const handleRenameDoc = async () => {
		if (!renamingDoc || !renamingDoc.title.trim() || renamingBusy) return;
		setRenamingBusy(true);
		try {
			const res = await fetch(`/api/library/documents/${encodeURIComponent(renamingDoc.id)}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: renamingDoc.title.trim() }),
			});
			const data = (await res.json()) as { document?: LibraryDocument; error?: string };
			if (!res.ok || !data.document) throw new Error(data.error || "重命名失败");
			const updated = data.document;
			setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
			setDocDetail((prev) => (prev && prev.document.id === updated.id ? { ...prev, document: updated } : prev));
			setRenamingDoc(null);
			setNotice({ kind: "ok", text: `已重命名为「${updated.title}」` });
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "重命名失败" });
		} finally {
			setRenamingBusy(false);
		}
	};

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Top Header */}
			<header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5 sm:px-4">
				<div className="flex min-w-0 items-center gap-2">
					<SidebarToggle />
					<BookOpenIcon className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
					<h1 className="truncate text-sm font-semibold">课程资料库</h1>
					<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground whitespace-nowrap">
						{documents.length} 份
					</span>
				</div>

				<div className="lh-notion-toolbar flex shrink-0 items-center gap-1">
					<NotionIconButton
						icon={ImageIcon}
						title="已有题库"
						aria-label="已有题库"
						onClick={() => router.push(studyHref)}
					/>
					<NotionIconButton
						icon={CheckSquareIcon}
						title={batchMode ? "退出批量选择" : "批量管理"}
						aria-label={batchMode ? "退出批量选择" : "批量管理"}
						active={batchMode}
						onClick={() => setBatchMode((v) => !v)}
					/>
					<NotionIconButton
						icon={QrCodeIcon}
						title="局域网同步 / 迁移"
						aria-label="局域网同步 / 迁移"
						onClick={() => setSyncOpen(true)}
					/>
					<NotionIconButton
						icon={HardDriveIcon}
						title="存储管理"
						aria-label="存储管理"
						onClick={() => setStorageOpen(true)}
					/>
					<NotionIconButton
						icon={SettingsIcon}
						title="解析设置"
						aria-label="解析设置"
						onClick={() => settingsDialog.open("library")}
					/>

					{/* Consolidated "+ 导入 ▾" Dropdown */}
					<div ref={importMenuRef} className="relative shrink-0">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={importing}
							aria-haspopup="menu"
							aria-expanded={importMenuOpen}
							onClick={() => {
								setManageMenuOpen(false);
								setImportMenuOpen((v) => !v);
							}}
							className="lh-glass-pill h-7 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs font-medium text-foreground"
						>
							{importing ? (
								<Loader2Icon className="mr-1 size-3.5 animate-spin" />
							) : (
								<PlusIcon className="mr-1 size-3.5" />
							)}
							导入
							<ChevronDownIcon className="ml-1 size-3 opacity-80" />
						</Button>
						{importMenuOpen && (
							<div
								role="menu"
								className="lh-glass-menu absolute right-0 top-full z-40 mt-1.5 w-48 p-1.5 text-xs text-popover-foreground"
							>
								<button
									type="button"
									role="menuitem"
									disabled={importing}
									onClick={() => {
										setImportMenuOpen(false);
										fileInputRef.current?.click();
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent disabled:opacity-50"
								>
									<UploadIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>导入文件</span>
								</button>
								<button
									type="button"
									role="menuitem"
									disabled={importing}
									onClick={() => {
										setImportMenuOpen(false);
										void handleImportFolder();
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent disabled:opacity-50"
								>
									<FolderInputIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>导入文件夹</span>
								</button>
								<button
									type="button"
									role="menuitem"
									disabled={importing}
									onClick={() => {
										setImportMenuOpen(false);
										zipInputRef.current?.click();
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent disabled:opacity-50"
								>
									<FileArchiveIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>导入 MinerU ZIP</span>
								</button>
								<hr className="my-1 border-border" />
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setImportMenuOpen(false);
										setCourseImportOpen(true);
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
								>
									<SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>识图导入课程</span>
								</button>
							</div>
						)}
					</div>

					{/* Consolidated "管理 ▾" Dropdown */}
					<div ref={manageMenuRef} className="relative shrink-0">
						<NotionIconButton
							icon={SlidersHorizontalIcon}
							title="解析引擎与更多"
							aria-label="解析引擎与更多"
							aria-haspopup="menu"
							aria-expanded={manageMenuOpen}
							active={manageMenuOpen}
							onClick={() => {
								setImportMenuOpen(false);
								setManageMenuOpen((v) => !v);
							}}
						/>
						{manageMenuOpen && (
							<div
								role="menu"
								className="lh-glass-menu absolute right-0 top-full z-40 mt-1.5 w-56 p-1.5 text-xs text-popover-foreground"
							>
								<div className="px-2 py-1.5">
									<label
										htmlFor="library-parser-provider-select"
										className="mb-1 block text-[11px] font-medium text-muted-foreground"
									>
										解析引擎
									</label>
									<select
										id="library-parser-provider-select"
										aria-label="选择解析供应商"
										value={parseProviderOverride || parserSettings.defaultProvider}
										onChange={(e) => setParseProviderOverride(e.target.value as BuiltinParserProviderId)}
										className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
									>
										<option value="native">本地原生解析</option>
										<option value="mineru-cloud">MinerU 官方云端</option>
										<option value="mineru-custom">自定义 MinerU 服务</option>
										<option value="mineru-zip">MinerU ZIP 导入</option>
									</select>
								</div>
								<hr className="my-1 border-border" />
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setManageMenuOpen(false);
										setBatchMode((prev) => {
											if (prev) setSelectedIds(new Set());
											return !prev;
										});
									}}
									className="flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
								>
									<span className="flex items-center gap-2">
										<CheckSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
										<span>{batchMode ? "退出批量选择" : "批量选择"}</span>
									</span>
									{batchMode && <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">已开启</span>}
								</button>
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setManageMenuOpen(false);
										setSyncOpen(true);
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
								>
									<QrCodeIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>局域网同步 / 迁移</span>
								</button>
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setManageMenuOpen(false);
										setStorageOpen(true);
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
								>
									<HardDriveIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>存储管理</span>
								</button>
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setManageMenuOpen(false);
										settingsDialog.open("library");
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
								>
									<SettingsIcon className="size-3.5 shrink-0 text-muted-foreground" />
									<span>解析设置</span>
								</button>
							</div>
						)}
					</div>
				</div>

				{/* Hidden file inputs */}
				<input
					ref={fileInputRef}
					type="file"
					multiple
					accept=".pdf,.md,.markdown,.txt,.zip,.docx,.pptx,.html"
					className="hidden"
					onChange={(e) => {
						if (e.target.files) void importFiles(e.target.files, true);
						e.target.value = "";
					}}
				/>
				<input
					ref={zipInputRef}
					type="file"
					multiple
					accept=".zip,application/zip"
					className="hidden"
					onChange={(e) => {
						if (e.target.files) void importFiles(e.target.files, true);
						e.target.value = "";
					}}
				/>
				<input
					ref={folderInputRef}
					type="file"
					multiple
					// @ts-expect-error webkitdirectory is standard in Chromium/WebKit
					webkitdirectory=""
					className="hidden"
					onChange={(e) => {
						if (e.target.files) void importFiles(e.target.files, true);
						e.target.value = "";
					}}
				/>
			</header>

			<HandoffBanner
				courseId={
					selectedCourseId && selectedCourseId !== "__unfiled__" ? selectedCourseId : undefined
				}
			/>

			{notice && (
				<div
					role="status"
					className={cn(
						"flex items-center justify-between border-b px-4 py-2 text-xs",
						notice.kind === "ok"
							? "border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
							: "border-destructive/30 bg-destructive/10 text-destructive",
					)}
				>
					<span>{notice.text}</span>
					<button type="button" onClick={() => setNotice(null)} aria-label="关闭提示">
						<XIcon className="size-3.5" />
					</button>
				</div>
			)}

			{/* Mobile Portrait Top Strip: Horizontal Course Pills + Search + Active Jobs Banner (hidden on md+ or when reading a doc full-screen) */}
			{!activeDocId && (
				<div className="flex flex-col gap-2 border-b border-border bg-muted/20 px-3 py-2 md:hidden">
					<form
						onSubmit={(e) => { e.preventDefault(); void handleSearch(); }}
						className="flex items-center gap-1.5"
					>
						<Input
							value={searchQuery}
							onChange={(e) => {
								setSearchQuery(e.target.value);
								if (!e.target.value.trim()) setSearchHits(null);
							}}
							placeholder="全文检索教材内容…"
							className="h-8 text-xs"
						/>
						<Button type="submit" size="sm" variant="secondary" disabled={searching} className="h-8 px-2.5">
							<SearchIcon className="size-3.5" />
						</Button>
					</form>

					<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs">
						<button
							type="button"
							onClick={() => selectCourseTab(null)}
							className={cn(
								"shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors",
								selectedCourseId === null ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
							)}
						>
							全部资料
						</button>
						<button
							type="button"
							onClick={() => selectCourseTab("__unfiled__")}
							className={cn(
								"shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors",
								selectedCourseId === "__unfiled__" ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
							)}
						>
							未分类
						</button>
						{courses.map((c) => {
							const courseSpec = getCourseNotionIcon(c.name);
							return (
								<button
									key={c.id}
									type="button"
									onClick={() => selectCourseTab(c.id)}
									className={cn(
										"inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] transition-colors",
										selectedCourseId === c.id ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
									)}
								>
									<NotionIconBadge icon={courseSpec.icon} tone={courseSpec.tone} size="xs" />
									<span>{c.name}</span>
								</button>
							);
						})}
						<button
							type="button"
							onClick={() => setShowMobileCourseInput((v) => !v)}
							className="shrink-0 rounded-full border border-dashed border-border px-2.5 py-1 text-[11px] text-muted-foreground"
						>
							+ 新建课程
						</button>
						<button
							type="button"
							onClick={() => setCourseImportOpen(true)}
							className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground"
						>
							<SparklesIcon className="size-3" /> 识图导入
						</button>
					</div>

					{availableFolders.length > 0 && (
						<div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs">
							<FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
							<button
								type="button"
								onClick={() => setSelectedFolder(null)}
								className={cn(
									"shrink-0 rounded-md px-2 py-0.5 text-[11px] transition-colors",
									selectedFolder === null ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
								)}
							>
								全部文件夹
							</button>
							{hasRootDocs && (
								<button
									type="button"
									onClick={() => setSelectedFolder("__root__")}
									className={cn(
										"shrink-0 rounded-md px-2 py-0.5 text-[11px] transition-colors",
										selectedFolder === "__root__" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
									)}
								>
									根目录
								</button>
							)}
							{availableFolders.map((folder) => (
								<button
									key={folder}
									type="button"
									onClick={() => setSelectedFolder(folder)}
									className={cn(
										"shrink-0 rounded-md px-2 py-0.5 font-mono text-[11px] transition-colors",
										selectedFolder === folder ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
									)}
								>
									/{folder}
								</button>
							))}
						</div>
					)}

					{showMobileCourseInput && (
						<form
							onSubmit={(e) => {
								e.preventDefault();
								void handleCreateCourse().then(() => setShowMobileCourseInput(false));
							}}
							className="flex items-center gap-1.5"
						>
							<Input
								value={newCourseName}
								onChange={(e) => setNewCourseName(e.target.value)}
								placeholder="输入新课程名称…"
								className="h-7 text-xs"
							/>
							<Button type="submit" size="sm" disabled={addingCourse || !newCourseName.trim()} className="h-7 text-xs">
								创建
							</Button>
						</form>
					)}

					{jobs.length > 0 && (
						<div className="rounded-md border border-border bg-background/80 px-2.5 py-1.5 text-[11px]">
							<button
								type="button"
								onClick={() => setShowMobileJobs((v) => !v)}
								className="flex w-full items-center justify-between gap-2"
							>
								<span className="flex items-center gap-1.5 font-medium">
									{hasActiveJobs && <Loader2Icon className="size-3 animate-spin text-blue-500" />}
									解析队列：{JOB_STATE_LABEL[jobs[0]!.state]} ({jobs[0]!.progress}%)
								</span>
								<span className="text-[10px] text-muted-foreground">{showMobileJobs ? "收起" : `展开 (${jobs.length})`}</span>
							</button>
							{showMobileJobs && (
								<div className="mt-2 space-y-1.5 border-t border-border pt-2">
									{jobs.slice(0, 5).map((j) => {
										const isActive = ACTIVE_STATES.has(j.state);

	return (
											<div key={j.id} className="flex items-center justify-between gap-2 text-[10px]">
												<div className="min-w-0 flex-1">
													<div className="truncate font-medium">{JOB_STATE_LABEL[j.state]} · {j.progress}%</div>
													{j.error && <div className="truncate text-destructive">{j.error}</div>}
												</div>
												{isActive && (
													<Button type="button" size="sm" variant="ghost" onClick={() => void handleJobAction(j.id, "cancel")} className="h-6 px-1.5 text-[10px]">
														取消
													</Button>
												)}
												{(j.state === "failed" || j.state === "cancelled") && (
													<Button type="button" size="sm" variant="ghost" onClick={() => void handleJobAction(j.id, "retry")} className="h-6 px-1.5 text-[10px]">
														重试
													</Button>
												)}
											</div>
										);
									})}
								</div>
							)}
						</div>
					)}
				</div>
			)}

			{/* Main Body: Left Course/Search Rail (md+) + Center Document List + Right Preview (full-screen on mobile when active) */}
			<div className="flex min-h-0 flex-1 flex-col md:flex-row overflow-hidden">
				{/* Left Rail: Courses & Search (tablet/desktop only) */}
				<aside className="hidden w-56 shrink-0 flex-col border-r border-border bg-muted/20 p-3 md:flex overflow-y-auto">
					<form
						onSubmit={(e) => { e.preventDefault(); void handleSearch(); }}
						className="mb-3 flex items-center gap-1"
					>
						<Input
							value={searchQuery}
							onChange={(e) => {
								setSearchQuery(e.target.value);
								if (!e.target.value.trim()) setSearchHits(null);
							}}
							placeholder="全文检索教材内容…"
							className="h-8 text-xs"
						/>
						<Button type="submit" size="sm" variant="secondary" disabled={searching} className="h-8 px-2">
							<SearchIcon className="size-3.5" />
						</Button>
					</form>

					<div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">课程分类</div>
					<div className="space-y-0.5 text-xs">
						<button
							type="button"
							onClick={() => selectCourseTab(null)}
							className={cn(
								"flex w-full items-center justify-between rounded px-2 py-1.5 text-left transition-colors",
								selectedCourseId === null ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
							)}
						>
							<span>全部资料</span>
						</button>
						<button
							type="button"
							onClick={() => selectCourseTab("__unfiled__")}
							className={cn(
								"flex w-full items-center justify-between rounded px-2 py-1.5 text-left transition-colors",
								selectedCourseId === "__unfiled__" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
							)}
						>
							<span>未分类</span>
						</button>
						{courses.map((c) => (
							<div
								key={c.id}
								className={cn(
									"group flex items-center justify-between rounded px-2 py-1.5 transition-colors",
									selectedCourseId === c.id ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
								)}
							>
								<button
									type="button"
									onClick={() => selectCourseTab(c.id)}
									className="min-w-0 flex-1 truncate text-left"
								>
									{c.name}
								</button>
								<button
									type="button"
									onClick={() => void handleDeleteCourse(c.id)}
									aria-label={`删除课程 ${c.name}`}
									className="opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
								>
									<Trash2Icon className="size-3" />
								</button>
							</div>
						))}
					</div>

					{availableFolders.length > 0 && (
						<div className="mt-4 border-t border-border pt-3">
							<div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
								<FolderIcon className="size-3" />
								<span>子文件夹筛选</span>
							</div>
							<div className="space-y-0.5 text-xs">
								<button
									type="button"
									onClick={() => setSelectedFolder(null)}
									className={cn(
										"flex w-full items-center rounded px-2 py-1 text-left transition-colors",
										selectedFolder === null ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
									)}
								>
									全部文件
								</button>
								{hasRootDocs && (
									<button
										type="button"
										onClick={() => setSelectedFolder("__root__")}
										className={cn(
											"flex w-full items-center rounded px-2 py-1 text-left transition-colors",
											selectedFolder === "__root__" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
										)}
									>
										根目录（无子文件夹）
									</button>
								)}
								{availableFolders.map((folder) => (
									<button
										key={folder}
										type="button"
										onClick={() => setSelectedFolder(folder)}
										className={cn(
											"flex w-full items-center truncate rounded px-2 py-1 text-left font-mono text-[11px] transition-colors",
											selectedFolder === folder ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
										)}
									>
										/{folder}
									</button>
								))}
							</div>
						</div>
					)}

					<form
						onSubmit={(e) => { e.preventDefault(); void handleCreateCourse(); }}
						className="mt-3 flex items-center gap-1"
					>
						<Input
							value={newCourseName}
							onChange={(e) => setNewCourseName(e.target.value)}
							placeholder="新建课程名…"
							className="h-7 text-xs"
						/>
						<Button type="submit" size="sm" variant="ghost" disabled={addingCourse || !newCourseName.trim()} className="h-7 px-2">
							<FolderPlusIcon className="size-3.5" />
						</Button>
					</form>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => setCourseImportOpen(true)}
						className="mt-2 h-7 w-full justify-center text-[11px]"
					>
						<SparklesIcon className="mr-1 size-3" /> 识图批量导入课程
					</Button>

					{/* Active Job Queue Summary */}
					{jobs.length > 0 && (
						<div className="mt-4 border-t border-border pt-3">
							<div className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
								<span>解析任务队列</span>
								{hasActiveJobs && <Loader2Icon className="size-3 animate-spin text-blue-500" />}
							</div>
							<div className="space-y-1.5">
								{jobs.slice(0, 6).map((j) => {
									const isActive = ACTIVE_STATES.has(j.state);

	return (
										<div key={j.id} className="rounded border border-border/70 bg-background p-2 text-[11px]">
											<div className="flex items-center justify-between gap-1">
												<span className="font-medium">{JOB_STATE_LABEL[j.state]}</span>
												<span className="font-mono text-[10px] text-muted-foreground">{j.progress}%</span>
											</div>
											{j.message && <p className="mt-0.5 truncate text-[10px] text-muted-foreground">{j.message}</p>}
											{j.error && <p className="mt-0.5 line-clamp-2 text-[10px] text-destructive">{j.error}</p>}
											<div className="mt-1.5 flex items-center gap-1">
												{isActive && (
													<Button
														type="button"
														size="sm"
														variant="ghost"
														onClick={() => void handleJobAction(j.id, "cancel")}
														className="h-5 px-1.5 text-[10px]"
													>
														<XCircleIcon className="mr-0.5 size-3" /> 取消
													</Button>
												)}
												{(j.state === "failed" || j.state === "cancelled") && (
													<Button
														type="button"
														size="sm"
														variant="ghost"
														onClick={() => void handleJobAction(j.id, "retry")}
														className="h-5 px-1.5 text-[10px]"
													>
														<RefreshCwIcon className="mr-0.5 size-3" /> 重试
													</Button>
												)}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					)}
				</aside>

				{/* Center: Search Results OR Document List (hidden on mobile when previewing a doc full-screen, and on lg+ when AI Companion split-pane is open) */}
				<section
					className={cn(
						"flex min-h-0 flex-1 flex-col overflow-hidden md:border-r md:border-border",
						docDetail ? (companionOpen ? "hidden md:flex lg:hidden" : "hidden md:flex") : "flex",
					)}
				>
					{visibleDocuments.length > 0 && searchHits === null && (batchMode || selectedDocs.length > 0) && (
						<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-accent/30 px-3 py-2 text-xs">
							<div className="flex items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={toggleSelectAllVisible}
									className="h-7 px-2 text-xs text-foreground"
								>
									{allVisibleSelected ? (
										<CheckSquareIcon className="mr-1.5 size-3.5 text-foreground" />
									) : (
										<SquareIcon className="mr-1.5 size-3.5 text-muted-foreground" />
									)}
									{allVisibleSelected
										? `取消全选 (${selectedDocs.length}/${visibleDocuments.length})`
										: selectedDocs.length > 0
											? `全选本页 (${selectedDocs.length}/${visibleDocuments.length})`
											: `一键全选 (${visibleDocuments.length})`}
								</Button>
								{selectedDocs.length > 0 && !allVisibleSelected && (
									<button
										type="button"
										onClick={() => setSelectedIds(new Set())}
										className="text-[11px] text-muted-foreground hover:text-foreground"
									>
										清空
									</button>
								)}
							</div>
							<div className="flex flex-wrap items-center gap-1.5">
								{selectedDocs.length > 0 && (
									<>
										<Button
											type="button"
											size="sm"
											variant="secondary"
											onClick={openClassifyModal}
											className="h-7 text-xs"
										>
											<FolderInputIcon className="mr-1 size-3" /> 归类到文件夹
										</Button>
										<Button
											type="button"
											size="sm"
											onClick={() => requestParseDocs(selectedDocs, false)}
											className="h-7 text-xs"
										>
											<PlayIcon className="mr-1 size-3" /> 批量解析
										</Button>
										<Button
											type="button"
											size="sm"
											variant="destructive"
											onClick={() => setConfirmAction({ kind: "delete_batch", docs: selectedDocs })}
											className="h-7 text-xs"
										>
											<Trash2Icon className="mr-1 size-3" /> 批量删除
										</Button>
									</>
								)}
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => {
										setBatchMode(false);
										setSelectedIds(new Set());
									}}
									className="h-7 px-2 text-xs text-muted-foreground"
								>
									完成
								</Button>
							</div>
						</div>
					)}

					<div className="flex-1 overflow-y-auto p-3">
						{searchHits !== null ? (
							<div className="space-y-2">
								<div className="flex items-center justify-between text-xs text-muted-foreground">
									<span>全文检索 “{searchQuery}” 共命中 {searchHits.length} 条</span>
									<Button type="button" size="sm" variant="ghost" onClick={() => { setSearchHits(null); setSearchQuery(""); }} className="h-6 text-xs">
										返回列表
									</Button>
								</div>
								{searchHits.length === 0 ? (
									<p className="py-8 text-center text-xs text-muted-foreground">未找到匹配的教材段落，请确认教材已解析。</p>
								) : (
									searchHits.map((hit, idx) => (
										<button
											key={`${hit.docId}-${hit.pageNo}-${idx}`}
											type="button"
											onClick={() => {
												if (activeDocId === hit.docId && docDetail && docDetail.document.id === hit.docId) {
													setActiveChapterIdx(findChapterIndexForPage(docDetail.chapters, hit.pageNo));
													setComparePage(Math.max(1, hit.pageNo));
												} else {
													pendingJumpRef.current = { docId: hit.docId, pageNo: hit.pageNo };
													setActiveDocId(hit.docId);
												}
												setDetailTab("markdown");
											}}
											className="block w-full rounded-md border border-border p-3 text-left transition-colors hover:bg-accent/50"
										>
											<div className="flex items-center justify-between gap-2 text-xs font-medium">
												<span className="truncate">{hit.docTitle}</span>
												<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">P.{hit.pageNo}</span>
											</div>
											{hit.chapterTitle && (
												<div className="mt-0.5 text-[11px] text-muted-foreground">{hit.chapterTitle}</div>
											)}
											<p data-lhzh-skip="" className="mt-1 line-clamp-3 text-xs text-foreground/80">{hit.snippet}</p>
										</button>
									))
								)}
							</div>
						) : documents.length === 0 ? (
							<div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-center text-muted-foreground">
								<BookOpenIcon className="size-8 opacity-40" />
								<p className="text-sm font-medium text-foreground">资料库暂无教材</p>
								<p className="max-w-sm text-xs">
									点击右上角「导入文件」「导入文件夹」或「导入 MinerU ZIP」添加 PDF 教材、课件与题库。解析完成后，教学 Agent 即可按章节、页码与原图精准调用。
								</p>
							</div>
						) : visibleDocuments.length === 0 ? (
							<div className="flex h-full flex-col items-center justify-center gap-2 py-16 text-center text-muted-foreground">
								<FolderIcon className="size-8 opacity-40" />
								<p className="text-sm font-medium text-foreground">当前子文件夹暂无资料</p>
								<Button type="button" size="sm" variant="secondary" onClick={() => setSelectedFolder(null)} className="h-7 text-xs">
									查看全部文件
								</Button>
							</div>
						) : (
							<div className="space-y-2">
								{visibleDocuments.map((doc) => {
									const checked = selectedIds.has(doc.id);
									const badge = DOC_STATUS_BADGE[doc.parseStatus];
									const isSelected = activeDocId === doc.id;

	return (
										<div
											key={doc.id}
											className={cn(
												"flex items-start gap-2.5 rounded-md border p-3 transition-colors",
												isSelected ? "border-foreground/40 bg-accent/50" : "border-border hover:bg-accent/30",
											)}
										>
											<button
												type="button"
												onClick={() => toggleSelect(doc.id)}
												className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
												aria-label={`选择 ${doc.title}`}
											>
												{checked ? <CheckSquareIcon className="size-4 text-foreground" /> : <SquareIcon className="size-4" />}
											</button>

											<div
												className="min-w-0 flex-1 cursor-pointer"
												onClick={() => setActiveDocId(doc.id)}
											>
												<div className="flex flex-wrap items-center gap-1.5">
													{(() => {
														const docSpec = getDocNotionIcon({
															fileName: doc.originalFilename,
															mimeType: doc.mimeType,
															parseStatus: doc.parseStatus,
														});
														return <NotionIconBadge icon={docSpec.icon} tone={docSpec.tone} size="sm" />;
													})()}
													<span data-lhzh-skip="" className="truncate text-xs font-medium text-foreground">{doc.title}</span>
													<span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", badge.cls)}>
														{badge.label}
													</span>
													{doc.pageCount > 0 && (
														<span className="text-[10px] text-muted-foreground">{doc.pageCount} 页</span>
													)}
												</div>
												<div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
													<span data-lhzh-skip="" className="truncate">{doc.originalFilename}</span>
													{doc.parseStatus === "parsed" && isDocOriginalPurged(doc) ? (
														<span className="rounded bg-muted px-1 text-[10px]">原 PDF 已清理</span>
													) : (
														<span>{formatBytes(doc.sizeBytes)}</span>
													)}
													{doc.folder && <span className="rounded bg-muted px-1">/{doc.folder}</span>}
													{doc.activeProvider && <span className="font-mono text-[10px]">{doc.activeProvider}</span>}
												</div>
											</div>

											<div className="flex shrink-0 items-center gap-0.5">
												<NotionIconButton
													icon={BookOpenIcon}
													title="阅读"
													aria-label="阅读"
													onClick={() => setActiveDocId(doc.id)}
												/>
												<NotionIconButton
													icon={SparklesIcon}
													title="AI 伴读"
													aria-label="AI 伴读"
													onClick={() => {
														setActiveDocId(doc.id);
														setCompanionOpen(true);
													}}
												/>
												<Button
													type="button"
													size="sm"
													variant="secondary"
													onClick={() => requestParseDocs([doc], doc.parseStatus === "parsed")}
													className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
												>
													<PlayIcon className="mr-1 size-3" />
													{doc.parseStatus === "parsed" ? "重新解析" : "解析"}
												</Button>
												<Button
													type="button"
													size="sm"
													variant="ghost"
													onClick={() => setConfirmAction({ kind: "delete_single", doc })}
													aria-label="删除资料"
													className="h-7 shrink-0 px-1.5 text-muted-foreground hover:text-destructive"
												>
													<Trash2Icon className="size-3.5" />
												</Button>
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</section>

				{/* Right Pane: Multimodal Document Detail & Preview (full-screen on mobile portrait, split with AI Companion on lg+) */}
				{docDetail && (() => {
					const originalPurged = isDocOriginalPurged(docDetail.document, docDetail.originalAvailable);
					const canPurgeOriginal =
						docDetail.document.parseStatus === "parsed" && !originalPurged && docDetail.document.sizeBytes > 0;
					const canComparePdf = docDetail.isPdf && docDetail.originalAvailable && !originalPurged;

					return (
					<aside
						className={cn(
							"flex min-h-0 flex-1 w-full flex-col overflow-hidden bg-background md:flex-none md:w-[46%]",
							companionOpen && "lg:flex-1 lg:w-auto",
						)}
					>
						<div className="flex items-center justify-between gap-1.5 border-b border-border px-2.5 py-2 sm:px-4">
							<div className="flex min-w-0 items-center gap-1.5">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => setActiveDocId(null)}
									className="h-7 shrink-0 whitespace-nowrap px-1.5 text-xs"
									aria-label="返回资料列表"
								>
									<ArrowLeftIcon className="size-4 shrink-0" />
									<span className="ml-0.5 whitespace-nowrap">返回</span>
								</Button>
								<div className="min-w-0">
									<div className="flex items-center gap-1.5">
										<h2 className="truncate text-xs font-semibold sm:text-sm">{docDetail.document.title}</h2>
										{docDetail.document.parseStatus === "parsed" && originalPurged && (
											<span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline-block">
												原 PDF 已清理
											</span>
										)}
									</div>
								</div>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								<Button
									type="button"
									size="sm"
									variant={inPageSearchOpen ? "secondary" : "ghost"}
									aria-label="页内搜索"
									aria-expanded={inPageSearchOpen}
									onClick={() => {
										setInPageSearchOpen((open) => {
											const next = !open;
											if (next) {
												setDetailTab("markdown");
											} else {
												setInPageSearchQuery("");
											}
											return next;
										});
									}}
									className="h-7 w-7 shrink-0 p-0"
								>
									<SearchIcon className="size-3.5" />
								</Button>
								<div ref={typographyRef} className="relative shrink-0">
									<Button
										type="button"
										size="sm"
										variant={typographyOpen ? "secondary" : "ghost"}
										aria-label="排版设置"
										aria-expanded={typographyOpen}
										onClick={() => setTypographyOpen((v) => !v)}
										className="h-7 w-7 shrink-0 p-0 font-serif text-xs font-semibold"
									>
										Aa
									</Button>
									{typographyOpen && (
										<div className="absolute right-0 top-8 z-30 w-56 rounded-lg border border-border bg-card p-3 text-xs shadow-xl">
											<div className="space-y-2.5">
												<div>
													<div className="mb-1.5 text-[11px] font-medium text-muted-foreground">字号</div>
													<div className="grid grid-cols-4 gap-1">
														{([
															{ id: "sm", label: "小" },
															{ id: "base", label: "标准" },
															{ id: "lg", label: "大" },
															{ id: "xl", label: "特大" },
														] as Array<{ id: ReaderFontSize; label: string }>).map((opt) => (
															<button
																key={opt.id}
																type="button"
																onClick={() => setReaderPrefs((p) => ({ ...p, fontSize: opt.id }))}
																className={cn(
																	"rounded border px-1.5 py-1 text-[11px] transition-colors",
																	readerPrefs.fontSize === opt.id
																		? "border-primary bg-primary text-primary-foreground font-medium"
																		: "border-border bg-background text-muted-foreground hover:text-foreground",
																)}
															>
																{opt.label}
															</button>
														))}
													</div>
												</div>
												<div>
													<div className="mb-1.5 text-[11px] font-medium text-muted-foreground">行距</div>
													<div className="grid grid-cols-3 gap-1">
														{([
															{ id: "compact", label: "紧凑" },
															{ id: "normal", label: "适中" },
															{ id: "relaxed", label: "宽松" },
														] as Array<{ id: ReaderLineHeight; label: string }>).map((opt) => (
															<button
																key={opt.id}
																type="button"
																onClick={() => setReaderPrefs((p) => ({ ...p, lineHeight: opt.id }))}
																className={cn(
																	"rounded border px-1.5 py-1 text-[11px] transition-colors",
																	readerPrefs.lineHeight === opt.id
																		? "border-primary bg-primary text-primary-foreground font-medium"
																		: "border-border bg-background text-muted-foreground hover:text-foreground",
																)}
															>
																{opt.label}
															</button>
														))}
													</div>
												</div>
											</div>
										</div>
									)}
								</div>
								<NotionIconButton
									icon={SparklesIcon}
									title="AI 伴读"
									aria-label="AI 伴读"
									aria-pressed={companionOpen}
									active={companionOpen}
									onClick={() => setCompanionOpen((v) => !v)}
								/>
								<div ref={moreMenuRef} className="relative shrink-0">
									<Button
										type="button"
										size="sm"
										variant="ghost"
										aria-label="更多操作"
										aria-haspopup="menu"
										aria-expanded={moreMenuOpen}
										onClick={() => setMoreMenuOpen((v) => !v)}
										className="h-7 w-7 shrink-0 p-0"
									>
										<MoreHorizontalIcon className="size-4" />
									</Button>
									{moreMenuOpen && (
										<div
											role="menu"
											className="lh-glass-menu absolute right-0 top-8 z-30 w-56 p-1.5 text-xs text-popover-foreground"
										>
											<button
												type="button"
												role="menuitem"
												disabled={planningLp}
												onClick={() => {
													setMoreMenuOpen(false);
													void handlePlanWithLearningPaths(docDetail.document);
												}}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent disabled:opacity-50"
											>
												<RouteIcon className="size-3.5 shrink-0 text-muted-foreground" />
												<span>用 Learning Paths 规划</span>
											</button>
											{docDetail.isPdf && (
												canComparePdf ? (
													<button
														type="button"
														role="menuitem"
														onClick={() => {
															setMoreMenuOpen(false);
															setDetailTab("markdown");
															setCompareOpen((v) => !v);
														}}
														className="flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
													>
														<span className="flex items-center gap-2">
															<Columns2Icon className="size-3.5 shrink-0 text-muted-foreground" />
															<span>对照原页</span>
														</span>
														{compareOpen && (
															<span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">已开启</span>
														)}
													</button>
												) : (
													<button
														type="button"
														role="menuitem"
														disabled
														className="flex w-full cursor-not-allowed items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-muted-foreground opacity-60"
													>
														<Columns2Icon className="size-3.5 shrink-0" />
														<span>对照原页（已清理）</span>
													</button>
												)
											)}
											<button
												type="button"
												role="menuitem"
												onClick={() => {
													setMoreMenuOpen(false);
													startTeachingWithPrompt(promptForDocument(docDetail.document));
												}}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
											>
												<SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />
												<span>用此教材开课教学</span>
											</button>
											<hr className="my-1 border-border" />
											{docDetail.markdown !== null && (
												<a
													role="menuitem"
													href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/export?format=markdown`}
													onClick={() => setMoreMenuOpen(false)}
													className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
												>
													<DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" />
													<span>导出 MD</span>
												</a>
											)}
											{!originalPurged && docDetail.originalAvailable ? (
												<a
													role="menuitem"
													href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/export?format=original`}
													onClick={() => setMoreMenuOpen(false)}
													className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
												>
													<DownloadIcon className="size-3.5 shrink-0 text-muted-foreground" />
													<span>下载原文件</span>
												</a>
											) : (
												<button
													type="button"
													role="menuitem"
													disabled
													className="flex w-full cursor-not-allowed items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-muted-foreground opacity-60"
												>
													<DownloadIcon className="size-3.5 shrink-0" />
													<span>下载原文件（已清理）</span>
												</button>
											)}
											<a
												role="menuitem"
												href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/bundle`}
												onClick={() => setMoreMenuOpen(false)}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
											>
												<FileArchiveIcon className="size-3.5 shrink-0 text-muted-foreground" />
												<span>导出资料包 (.lhdoc.zip)</span>
											</a>
											<a
												role="menuitem"
												href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/learning-path?download=1`}
												onClick={() => setMoreMenuOpen(false)}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
											>
												<ListTreeIcon className="size-3.5 shrink-0 text-muted-foreground" />
												<span>导出学习路径包</span>
											</a>
											<hr className="my-1 border-border" />
											{!originalPurged && docDetail.originalAvailable && (
												<button
													type="button"
													role="menuitem"
													onClick={() => {
														setMoreMenuOpen(false);
														requestParseDocs([docDetail.document], true);
													}}
													className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
												>
													<RefreshCwIcon className="size-3.5 shrink-0 text-muted-foreground" />
													<span>重新解析</span>
												</button>
											)}
											<button
												type="button"
												role="menuitem"
												onClick={() => {
													setMoreMenuOpen(false);
													setRenamingDoc({ id: docDetail.document.id, title: docDetail.document.title });
												}}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left hover:bg-accent"
											>
												<FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
												<span>重命名标题</span>
											</button>
											{canPurgeOriginal && (
												<button
													type="button"
													role="menuitem"
													onClick={() => {
														setMoreMenuOpen(false);
														setConfirmAction({ kind: "purge_original", doc: docDetail.document });
													}}
													className="flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
												>
													<span className="flex items-center gap-2">
														<HardDriveIcon className="size-3.5 shrink-0" />
														<span>仅删除原 PDF 释放空间</span>
													</span>
												</button>
											)}
											{docDetail.document.parseStatus === "parsed" && originalPurged && (
												<div
													role="menuitem"
													aria-disabled="true"
													className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-[11px] text-emerald-600 dark:text-emerald-400"
												>
													<HardDriveIcon className="size-3.5 shrink-0" />
													<span>原 PDF 已清理（解析内容完好）</span>
												</div>
											)}
											<hr className="my-1 border-border" />
											<button
												type="button"
												role="menuitem"
												onClick={() => {
													setMoreMenuOpen(false);
													setConfirmAction({ kind: "delete_single", doc: docDetail.document });
												}}
												className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-left text-destructive hover:bg-destructive/10"
											>
												<Trash2Icon className="size-3.5 shrink-0" />
												<span>删除此资料</span>
											</button>
										</div>
									)}
								</div>
							</div>
						</div>

						<div className="flex items-center gap-1 overflow-x-auto border-b border-border px-3 py-1.5 text-xs">
							{([
								{ id: "markdown", label: "正文精排", icon: FileTextIcon },
								{ id: "outline", label: `章节 (${docDetail.chapters.length})`, icon: ListTreeIcon },
								{ id: "figures", label: `图表 (${docDetail.figures.length})`, icon: ImageIcon },
								{ id: "paths", label: `路径 (${lpLinks?.linkedNodes.length ?? 0})`, icon: RouteIcon },
								{ id: "jobs", label: `任务 (${docDetail.jobs.length})`, icon: RefreshCwIcon },
							] as const).map((t) => {
								const Icon = t.icon;

	return (
									<button
										key={t.id}
										type="button"
										onClick={() => setDetailTab(t.id)}
										className={cn(
											"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-2.5 py-1 text-[11px] transition-colors",
											detailTab === t.id ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
										)}
									>
										<Icon className="size-3 shrink-0" /> {t.label}
									</button>
								);
							})}
						</div>

						{inPageSearchOpen && (
							<div className="flex items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
								<SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
								<Input
									ref={inPageSearchInputRef}
									value={inPageSearchQuery}
									onChange={(e) => {
										setInPageSearchQuery(e.target.value);
										setInPageActiveMatch(0);
									}}
									onKeyDown={(e) => {
										if (e.key === "Enter") {
											e.preventDefault();
											stepInPageMatch(e.shiftKey ? -1 : 1);
										} else if (e.key === "Escape") {
											e.preventDefault();
											setInPageSearchOpen(false);
											setInPageSearchQuery("");
										}
									}}
									placeholder="在当前章节搜索…"
									className="h-7 flex-1 border-border/70 bg-background text-xs"
								/>
								{inPageSearchQuery.trim() && (
									<span className="shrink-0 whitespace-nowrap font-mono text-[11px] text-muted-foreground">
										{inPageMatchCount > 0 ? `第 ${inPageActiveMatch + 1} / ${inPageMatchCount} 处` : "第 0 / 0 处"}
									</span>
								)}
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={inPageMatchCount <= 0}
									onClick={() => stepInPageMatch(-1)}
									aria-label="上一处匹配"
									className="h-7 w-7 shrink-0 p-0"
								>
									<ChevronUpIcon className="size-3.5" />
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={inPageMatchCount <= 0}
									onClick={() => stepInPageMatch(1)}
									aria-label="下一处匹配"
									className="h-7 w-7 shrink-0 p-0"
								>
									<ChevronDownIcon className="size-3.5" />
								</Button>
								{inPageSearchQuery && (
									<Button
										type="button"
										size="sm"
										variant="ghost"
										onClick={() => {
											setInPageSearchQuery("");
											setInPageActiveMatch(0);
											inPageSearchInputRef.current?.focus();
										}}
										aria-label="清空搜索"
										className="h-7 px-1.5 text-[11px] text-muted-foreground"
									>
										清空
									</Button>
								)}
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => {
										setInPageSearchOpen(false);
										setInPageSearchQuery("");
									}}
									aria-label="关闭页内搜索"
									className="h-7 w-7 shrink-0 p-0"
								>
									<XIcon className="size-3.5" />
								</Button>
							</div>
						)}

						<div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
							<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
								{/* Top Reading Progress Thin Bar (2.5px) */}
								<div
									aria-hidden="true"
									className="h-[2.5px] w-full shrink-0 overflow-hidden bg-muted/50"
								>
									<div
										className="h-full bg-primary/80 transition-[width] duration-150 ease-out"
										style={{ width: `${readProgress}%` }}
									/>
								</div>

								<div
									ref={detailScrollRef}
									onScroll={(e) => {
										const el = e.currentTarget;
										setReadProgress(computeScrollPercent(el.scrollTop, el.scrollHeight, el.clientHeight));
									}}
									className="flex-1 overflow-y-auto p-4 text-xs"
								>
							{docDetail.mergeReport && (
								<details className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px]">
									<summary className="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground">
										<span>
											由 {docDetail.mergeReport.chunkCount} 个分片自动合并（原书 {docDetail.mergeReport.totalPages} 页，有效内容 {docDetail.mergeReport.pagesWithContent} 页）
										</span>
										{docDetail.mergeReport.needsReview.length > 0 ? (
											<span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
												{docDetail.mergeReport.needsReview.length} 处待核验
											</span>
										) : (
											<span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
												完整合并
											</span>
										)}
									</summary>
									{docDetail.mergeReport.needsReview.length > 0 && (
										<ul className="mt-2 space-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
											{docDetail.mergeReport.needsReview.map((item, i) => (
												<li key={i}>
													• 第 {item.fromPage}-{item.toPage} 页：{item.detail}
												</li>
											))}
										</ul>
									)}
								</details>
							)}
							{detailTab === "markdown" && (() => {
								const md = docDetail.markdown;
								if (!md) {
									return <p className="py-8 text-center text-muted-foreground">该文档尚未解析，点击右上角「··· → 重新解析」或返回列表点击「解析」开始处理。</p>;
								}
								const chapters = docDetail.chapters;
								const hasChapters = chapters.length > 0;
								const safeChIdx = hasChapters ? Math.min(activeChapterIdx, chapters.length - 1) : 0;
								const currentChapter = hasChapters ? chapters[safeChIdx]! : null;
								const totalChunks = Math.max(1, Math.ceil(md.length / FALLBACK_CHUNK_CHARS));
								const safeChunkIdx = Math.min(fallbackChunkIdx, totalChunks - 1);

								let slice = "";
								let chapterClipped = false;
								if (currentChapter) {
									const start = Math.max(0, Math.min(md.length, currentChapter.charStart));
									const end = Math.max(start, Math.min(md.length, currentChapter.charEnd));
									const rawSlice = md.slice(start, end);
									chapterClipped = rawSlice.length > MAX_READER_SLICE_CHARS;
									slice = chapterClipped ? rawSlice.slice(0, MAX_READER_SLICE_CHARS) : rawSlice;
								} else {
									slice = md.slice(safeChunkIdx * FALLBACK_CHUNK_CHARS, (safeChunkIdx + 1) * FALLBACK_CHUNK_CHARS);
								}

								const canCompare = canComparePdf;
								const showCompare = canCompare && compareOpen;
								const splitCompare = showCompare && detailWide;


	return (
									<div className="space-y-4">
										{currentChapter && (
											<div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2">
												<div className="min-w-0">
													<div className="truncate font-medium text-foreground">{currentChapter.title}</div>
													<div className="text-[10px] text-muted-foreground">
														第 {safeChIdx + 1} / {chapters.length} 节
														{currentChapter.pageStart !== null
															? ` · PDF P.${currentChapter.pageStart}${currentChapter.pageEnd && currentChapter.pageEnd !== currentChapter.pageStart ? `–${currentChapter.pageEnd}` : ""}`
															: ""}
													</div>
												</div>
												<div className="flex shrink-0 items-center gap-1.5">
													{showCompare && (
														<Button
															type="button"
															size="sm"
															variant="outline"
															onClick={() => setCompareOpen(false)}
															className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
														>
															<Columns2Icon className="mr-1 size-3" /> 关闭对照
														</Button>
													)}
													<Button
														type="button"
														size="sm"
														variant="outline"
														onClick={() => startTeachingWithPrompt(promptForPractice(docDetail.document, currentChapter))}
														className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
													>
														<ListChecksIcon className="mr-1 size-3" /> 刷题练习
													</Button>
													<Button
														type="button"
														size="sm"
														variant="secondary"
														onClick={() => startTeachingWithPrompt(promptForChapter(docDetail.document, currentChapter))}
														className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
													>
														<SparklesIcon className="mr-1 size-3" /> 学习此章节
													</Button>
												</div>
											</div>
										)}

										{!currentChapter && showCompare && (
											<div className="flex justify-end">
												<Button
													type="button"
													size="sm"
													variant="outline"
													onClick={() => setCompareOpen(false)}
													className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
												>
													<Columns2Icon className="mr-1 size-3" /> 关闭对照
												</Button>
											</div>
										)}

										{showCompare && !splitCompare && (
											<PdfPageCompare
												docId={docDetail.document.id}
												page={comparePage}
												pageCount={docDetail.document.pageCount}
												onPageChange={setComparePage}
												onZoom={(src, caption) => openLightbox({ src, caption, pageNo: comparePage })}
												variant="inline"
											/>
										)}

										<div className={cn(splitCompare && "grid grid-cols-2 items-start gap-4")}>
											<div className="min-w-0">
												<LibraryMarkdown
													text={slice}
													searchQuery={inPageSearchOpen ? inPageSearchQuery : ""}
													activeMatchIndex={inPageActiveMatch}
													onMatchCountChange={handleMatchCountChange}
													readerClassName={readerClassName}
													onAskSelection={(selectedText) => {
														askCompanion(`我在阅读这一段内容时有疑问，请帮我深入讲解：\n\n> ${selectedText}`);
													}}
													onImageClick={(src, alt) =>
														openLightbox({
															src,
															caption: alt,
															pageNo: currentChapter?.pageStart ?? null,
														})
													}
												/>
											</div>
											{splitCompare && (
												<PdfPageCompare
													docId={docDetail.document.id}
													page={comparePage}
													pageCount={docDetail.document.pageCount}
													onPageChange={setComparePage}
													onZoom={(src, caption) => openLightbox({ src, caption, pageNo: comparePage })}
													variant="side"
												/>
											)}
										</div>

										{chapterClipped && (
											<p className="rounded bg-muted px-3 py-2 text-[11px] text-muted-foreground">
												当前章节较长，预览仅显示前 {MAX_READER_SLICE_CHARS.toLocaleString()} 字符；Agent 对话可按 `read_section` / `read_page` 分页读取完整内容，也可在右上角「···」导出完整 Markdown。
											</p>
										)}

										{/* Chapter / Page Footer Navigation */}
										<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
											<div className="flex items-center gap-1.5">
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={hasChapters ? safeChIdx <= 0 : safeChunkIdx <= 0}
													onClick={() => {
														if (hasChapters) setActiveChapterIdx((i) => Math.max(0, i - 1));
														else setFallbackChunkIdx((i) => Math.max(0, i - 1));
													}}
													className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
												>
													<ChevronLeftIcon className="mr-0.5 size-3.5" />
													{hasChapters ? "上一节" : "上一页"}
												</Button>
												<span className="px-1 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
													{hasChapters ? `${safeChIdx + 1} / ${chapters.length}` : `${safeChunkIdx + 1} / ${totalChunks}`}
												</span>
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={hasChapters ? safeChIdx >= chapters.length - 1 : safeChunkIdx >= totalChunks - 1}
													onClick={() => {
														if (hasChapters) setActiveChapterIdx((i) => Math.min(chapters.length - 1, i + 1));
														else setFallbackChunkIdx((i) => Math.min(totalChunks - 1, i + 1));
													}}
													className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
												>
													{hasChapters ? "下一节" : "下一页"}
													<ChevronRightIcon className="ml-0.5 size-3.5" />
												</Button>
											</div>
											<div className="flex items-center gap-1.5">
												{currentChapter && (
													<Button
														type="button"
														size="sm"
														variant="outline"
														onClick={() => startTeachingWithPrompt(promptForPractice(docDetail.document, currentChapter))}
														className="h-7 shrink-0 whitespace-nowrap px-2 text-[11px]"
													>
														<ListChecksIcon className="mr-1 size-3" /> 刷题练习
													</Button>
												)}
												<Button
													type="button"
													size="sm"
													onClick={() =>
														startTeachingWithPrompt(
															currentChapter
																? promptForChapter(docDetail.document, currentChapter)
																: promptForDocument(docDetail.document),
														)
													}
													className="h-7 shrink-0 whitespace-nowrap px-2.5 text-[11px]"
												>
													<SparklesIcon className="mr-1 size-3" />
													{currentChapter ? "学习此章节" : "用此教材教学"}
												</Button>
											</div>
										</div>
									</div>
								);
							})()}

							{detailTab === "outline" && (
								docDetail.chapters.length === 0 ? (
									<p className="py-8 text-center text-muted-foreground">暂无章节大纲。</p>
								) : (
									<ul className="space-y-1">
										{docDetail.chapters.map((ch, idx) => (
											<li
												key={ch.id}
												style={{ paddingLeft: `${Math.min(36, (ch.level - 1) * 12)}px` }}
												className={cn(
													"flex items-center justify-between gap-2 rounded px-2 py-1.5 transition-colors hover:bg-accent/50",
													idx === activeChapterIdx && "bg-accent/60 font-medium",
												)}
											>
												<button
													type="button"
													onClick={() => {
														setActiveChapterIdx(idx);
														setDetailTab("markdown");
													}}
													className="min-w-0 flex-1 truncate text-left"
												>
												<span data-lhzh-skip="">{ch.title}</span>
												</button>
												<div className="flex shrink-0 items-center gap-1.5">
													{(() => {
														const chNodes = lpLinks?.linkedNodes.filter((n) => n.chapterId === ch.id) ?? [];
														if (chNodes.length === 0) return null;
														const masteredCount = chNodes.filter((n) => n.progressionState === "mastered").length;
														const anyLearning = chNodes.some((n) => n.progressionState === "learning");
														const allMastered = masteredCount === chNodes.length;

	return (
															<span
																className={cn(
																	"shrink-0 rounded px-1.5 py-0.5 text-[10px] whitespace-nowrap",
																	allMastered
																		? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
																		: anyLearning
																			? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
																			: "bg-muted text-muted-foreground",
																)}
															>
																已掌握 {masteredCount}/{chNodes.length}
															</span>
														);
													})()}
													{ch.pageStart !== null && (
														<span className="shrink-0 font-mono text-[10px] text-muted-foreground whitespace-nowrap">
															P.{ch.pageStart}{ch.pageEnd && ch.pageEnd !== ch.pageStart ? `–${ch.pageEnd}` : ""}
														</span>
													)}
													<Button
														type="button"
														size="sm"
														variant="ghost"
														onClick={() => startTeachingWithPrompt(promptForPractice(docDetail.document, ch))}
														className="h-6 shrink-0 whitespace-nowrap px-1.5 text-[10px]"
														title="刷题练习"
													>
														<ListChecksIcon className="size-3" />
													</Button>
													<Button
														type="button"
														size="sm"
														variant="ghost"
														onClick={() => startTeachingWithPrompt(promptForChapter(docDetail.document, ch))}
														className="h-6 shrink-0 whitespace-nowrap px-1.5 text-[10px]"
														title="学习此章节"
													>
														<SparklesIcon className="size-3" />
													</Button>
												</div>
											</li>
										))}
									</ul>
								)
							)}

							{detailTab === "figures" && (
								docDetail.figures.length === 0 ? (
									<p className="py-8 text-center text-muted-foreground">暂无提取的图表与插图。</p>
								) : (
									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
										{docDetail.figures.map((fig) => {
											const parsedPrefix = docDetail.document.parsedDirRelPath
												? `${docDetail.document.parsedDirRelPath}/`
												: "";
											const relInsideParsed = parsedPrefix && fig.relPath.startsWith(parsedPrefix)
												? fig.relPath.slice(parsedPrefix.length)
												: fig.relPath;
											const src = `/api/library/documents/${encodeURIComponent(docDetail.document.id)}/assets/${relInsideParsed.split("/").map(encodeURIComponent).join("/")}`;

	return (
												<div key={fig.id} className="flex flex-col rounded-md border border-border bg-muted/20 p-2">
													<div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
														<span className="uppercase">{fig.kind}</span>
														{fig.pageNo !== null && <span className="font-mono">PDF P.{fig.pageNo}</span>}
													</div>
													{/* eslint-disable-next-line @next/next/no-img-element */}
													<img
														src={src}
														alt={fig.caption || fig.id}
														loading="lazy"
														onClick={() => openLightbox({ src, caption: fig.caption, pageNo: fig.pageNo, figureId: fig.id })}
														className="max-h-48 w-full cursor-zoom-in rounded bg-background object-contain"
													/>
													{fig.caption && <p data-lhzh-skip="" className="mt-1.5 line-clamp-2 text-[11px]">{fig.caption}</p>}
													<Button
														type="button"
														size="sm"
														variant="secondary"
														onClick={() =>
															askCompanion(
																promptForFigure(docDetail.document, {
																	caption: fig.caption,
																	figureId: fig.id,
																	pageNo: fig.pageNo,
																}),
																{ imageUrl: src, imageAlt: fig.caption || fig.id },
															)
														}
														className="mt-2 h-7 w-full whitespace-nowrap text-[11px]"
													>
														<SparklesIcon className="mr-1 size-3" /> 向 AI 提问此图
													</Button>
												</div>
											);
										})}
									</div>
								)
							)}

							{detailTab === "paths" && (
								!lpLinks || !lpLinks.pluginInstalled ? (
									<div className="space-y-3 rounded-md border border-border bg-muted/20 p-4 text-center">
										<p className="text-muted-foreground">
											尚未检测到 Learning Paths 插件数据。安装并启用 Learning Paths 插件后，可在此直接查看本教材关联的知识节点与掌握进度。
										</p>
										<div className="flex flex-wrap items-center justify-center gap-2">
											<Button
												type="button"
												size="sm"
												disabled={planningLp}
												onClick={() => void handlePlanWithLearningPaths(docDetail.document)}
												className="h-8 text-xs"
											>
												{planningLp ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <RouteIcon className="mr-1.5 size-3.5" />}
												用 Learning Paths 规划
											</Button>
											<a
												href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/learning-path?download=1`}
												className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium hover:bg-accent"
											>
												<DownloadIcon className="size-3.5" /> 导出大纲包
											</a>
										</div>
									</div>
								) : lpLinks.linkedNodes.length === 0 ? (
									<div className="space-y-3 rounded-md border border-border bg-muted/20 p-4 text-center">
										<p className="text-muted-foreground">
											已检测到 {lpLinks.totalPaths} 条学习路径，但暂无节点关联到本教材。点击下方按钮将本教材大纲包直接交给 Learning Paths 规划：
										</p>
										<div className="flex flex-wrap items-center justify-center gap-2">
											<Button
												type="button"
												size="sm"
												disabled={planningLp}
												onClick={() => void handlePlanWithLearningPaths(docDetail.document)}
												className="h-8 text-xs"
											>
												{planningLp ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <RouteIcon className="mr-1.5 size-3.5" />}
												用 Learning Paths 规划
											</Button>
											<a
												href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/learning-path?download=1`}
												className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium hover:bg-accent"
											>
												<DownloadIcon className="size-3.5" /> 导出大纲包
											</a>
										</div>
									</div>
								) : (
									<div className="space-y-4">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="text-[11px] text-muted-foreground">
												已关联 {lpLinks.linkedNodes.length} 个知识节点
											</span>
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={planningLp}
												onClick={() => void handlePlanWithLearningPaths(docDetail.document)}
												className="h-7 text-xs"
											>
												{planningLp ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : <RouteIcon className="mr-1 size-3" />}
												用 Learning Paths 规划
											</Button>
										</div>
										{Array.from(
											lpLinks.linkedNodes.reduce((acc, node) => {
												const list = acc.get(node.pathTitle) ?? [];
												list.push(node);
												acc.set(node.pathTitle, list);
												return acc;
											}, new Map<string, LinkedLearningPathNodeClient[]>()),
										).map(([pathTitle, nodes]) => (
											<div key={pathTitle} className="space-y-2 rounded-md border border-border p-3">
												<div className="flex items-center justify-between gap-2">
													<span className="font-medium text-foreground">{pathTitle}</span>
													{nodes[0]?.pathId && (
														<button
															type="button"
															onClick={() => {
																recordLearningPathVisit({
																	pathId: nodes[0]!.pathId,
																	docId: docDetail.document.id,
																	courseId: docDetail.document.courseId,
																});
																router.push(`/plugins/learning-path/paths?pathId=${encodeURIComponent(nodes[0]!.pathId)}`);
															}}
															className="text-[11px] text-muted-foreground underline hover:text-foreground"
														>
															打开路径
														</button>
													)}
												</div>
												<ul className="space-y-2">
													{nodes.map((node) => {
														const badgeCls =
															node.progressionState === "mastered"
																? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
																: node.progressionState === "learning"
																	? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
																	: "bg-muted text-muted-foreground";
														const badgeLabel =
															node.progressionState === "mastered"
																? "已掌握"
																: node.progressionState === "learning"
																	? "学习中"
																	: "未开始";
														const targetPage = node.pageNo ?? (
															node.chapterId
																? (docDetail.chapters.find((c) => c.id === node.chapterId)?.pageStart ?? null)
																: null
														);

	return (
															<li key={`${node.pathId}:${node.nodeId}`} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-2">
																<div className="min-w-0 flex-1">
																	<div className="flex items-center gap-1.5">
																		<span className="truncate font-medium text-foreground">{node.nodeTitle}</span>
																		<span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px]", badgeCls)}>{badgeLabel}</span>
																	</div>
																	<div className="mt-0.5 text-[10px] text-muted-foreground">
																		{[node.nodeType, node.chapter, node.pages ? `P.${node.pages}` : ""].filter(Boolean).join(" · ")}
																	</div>
																</div>
																<div className="flex shrink-0 items-center gap-1">
																	{(node.chapterId || targetPage !== null) && (
																		<Button
																			type="button"
																			size="sm"
																			variant="outline"
																			onClick={() => {
																				recordLearningPathVisit({
																					pathId: node.pathId,
																					nodeId: node.nodeId,
																					docId: docDetail.document.id,
																					courseId: docDetail.document.courseId,
																				});
																				const chIdx = node.chapterId
																					? docDetail.chapters.findIndex((c) => c.id === node.chapterId)
																					: (targetPage !== null ? findChapterIndexForPage(docDetail.chapters, targetPage) : -1);
																				if (chIdx >= 0) setActiveChapterIdx(chIdx);
																				if (targetPage !== null) {
																					setComparePage(Math.max(1, targetPage));
																					if (docDetail.isPdf && docDetail.originalAvailable) {
																						setCompareOpen(true);
																					}
																				}
																				setDetailTab("markdown");
																			}}
																			className="h-6 px-2 text-[10px]"
																		>
																			{targetPage !== null ? `跳到 P.${targetPage}` : "跳到章节"}
																		</Button>
																	)}
																	<Button
																		type="button"
																		size="sm"
																		variant="outline"
																		onClick={() => {
																			recordLearningPathVisit({
																				pathId: node.pathId,
																				nodeId: node.nodeId,
																				docId: docDetail.document.id,
																				courseId: docDetail.document.courseId,
																			});
																			startTeachingWithPrompt(promptForLpNode(docDetail.document, node, "practice"));
																		}}
																		className="h-6 px-2 text-[10px]"
																	>
																		刷题
																	</Button>
																	<Button
																		type="button"
																		size="sm"
																		variant="secondary"
																		onClick={() => {
																			recordLearningPathVisit({
																				pathId: node.pathId,
																				nodeId: node.nodeId,
																				docId: docDetail.document.id,
																				courseId: docDetail.document.courseId,
																			});
																			startTeachingWithPrompt(promptForLpNode(docDetail.document, node, "teach"));
																		}}
																		className="h-6 px-2 text-[10px]"
																	>
																		开课
																	</Button>
																</div>
															</li>
														);
													})}
												</ul>
											</div>
										))}
									</div>
								)
							)}

							{detailTab === "jobs" && (
								<div className="space-y-2">
									{docDetail.jobs.map((j) => (
										<div key={j.id} className="rounded border border-border p-2.5 text-[11px]">
											<div className="flex items-center justify-between">
												<span className="font-medium">{JOB_STATE_LABEL[j.state]} · {j.provider}</span>
												<span className="font-mono text-[10px] text-muted-foreground">{j.progress}%</span>
											</div>
											{j.message && <p className="mt-0.5 text-muted-foreground">{j.message}</p>}
											{j.error && <p className="mt-1 text-destructive">{j.error}</p>}
										</div>
									))}
								</div>
							)}
								</div>
							</div>

							{companionContext && (
								<TextbookAiCompanion
									open={companionOpen}
									onClose={() => setCompanionOpen(false)}
									context={companionContext}
									pendingPrompt={companionPendingPrompt}
								/>
							)}
						</div>
					</aside>
					);
				})()}
			</div>

			{/* Full-Screen Pinch/Double-Tap Zoomable Image Lightbox */}
			{lightbox && (
				<ImageLightbox
					src={lightbox.src}
					alt={lightbox.caption}
					pageNo={lightbox.pageNo}
					onClose={() => setLightbox(null)}
					onAskImage={
						docDetail
							? (src, alt) => {
								askCompanion(
									promptForFigure(docDetail.document, {
										caption: alt,
										figureId: lightbox.figureId,
										pageNo: lightbox.pageNo,
									}),
									{ imageUrl: src, imageAlt: alt },
								);
							}
							: undefined
					}
				/>
			)}

			{/* Batch Classify to Course / Subfolder Modal */}
			{classifyOpen && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
					<div className="w-full max-w-md rounded-xl border border-border bg-background p-5 shadow-2xl">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-2 text-sm font-semibold text-foreground">
								<FolderInputIcon className="size-4 text-foreground" />
								<span>批量归类资料（已选 {selectedDocs.length} 份）</span>
							</div>
							<button
								type="button"
								onClick={() => setClassifyOpen(false)}
								aria-label="关闭弹窗"
								className="rounded p-1 text-muted-foreground hover:text-foreground"
							>
								<XIcon className="size-4" />
							</button>
						</div>

						<div className="mt-4 space-y-4 text-xs">
							<div className="space-y-1.5">
								<label className="block text-[11px] font-medium text-muted-foreground">目标课程目录</label>
								<div className="flex flex-wrap gap-1.5">
									<button
										type="button"
										onClick={() => setClassifyCourseId("__unfiled__")}
										className={cn(
											"rounded-full border px-2.5 py-1 text-[11px] transition-colors",
											classifyCourseId === "__unfiled__"
												? "border-foreground bg-foreground text-background font-medium"
												: "border-border bg-muted/50 text-muted-foreground hover:text-foreground",
										)}
									>
										未分类
									</button>
									{courses.map((c) => (
										<button
											key={c.id}
											type="button"
											onClick={() => setClassifyCourseId(c.id)}
											className={cn(
												"rounded-full border px-2.5 py-1 text-[11px] transition-colors",
												classifyCourseId === c.id
													? "border-foreground bg-foreground text-background font-medium"
													: "border-border bg-muted/50 text-muted-foreground hover:text-foreground",
											)}
										>
											{c.name}
										</button>
									))}
									<button
										type="button"
										onClick={() => setClassifyCourseId("__new__")}
										className={cn(
											"rounded-full border border-dashed px-2.5 py-1 text-[11px] transition-colors",
											classifyCourseId === "__new__"
												? "border-foreground bg-accent font-medium text-foreground"
												: "border-border text-muted-foreground hover:text-foreground",
										)}
									>
										+ 新建课程
									</button>
								</div>

								{classifyCourseId === "__new__" && (
									<Input
										value={classifyNewCourse}
										onChange={(e) => setClassifyNewCourse(e.target.value)}
										placeholder="输入新课程名称（例如：高等数学）…"
										className="mt-2 h-8 text-xs"
										autoFocus
									/>
								)}
							</div>

							<div className="space-y-1.5">
								<div className="flex items-center justify-between">
									<label className="block text-[11px] font-medium text-muted-foreground">
										子文件夹路径（可选，留空放在根目录）
									</label>
									{classifyFolder && (
										<button
											type="button"
											onClick={() => setClassifyFolder("")}
											className="text-[11px] text-muted-foreground hover:text-foreground"
										>
											清空
										</button>
									)}
								</div>
								<Input
									value={classifyFolder}
									onChange={(e) => setClassifyFolder(e.target.value)}
									placeholder="例如：课件/第1章 或 习题集"
									className="h-8 font-mono text-xs"
								/>
								{availableFolders.length > 0 && (
									<div className="flex flex-wrap items-center gap-1 pt-0.5">
										<span className="text-[10px] text-muted-foreground">已有文件夹：</span>
										{availableFolders.slice(0, 8).map((folder) => (
											<button
												key={folder}
												type="button"
												onClick={() => setClassifyFolder(folder)}
												className={cn(
													"rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
													classifyFolder.trim() === folder
														? "border-foreground bg-accent text-foreground"
														: "border-border text-muted-foreground hover:text-foreground",
												)}
											>
												/{folder}
											</button>
										))}
									</div>
								)}
							</div>
						</div>

						<div className="mt-5 flex items-center justify-end gap-2">
							<Button type="button" size="sm" variant="ghost" disabled={classifying} onClick={() => setClassifyOpen(false)}>
								取消
							</Button>
							<Button type="button" size="sm" disabled={classifying} onClick={() => void handleBatchClassify()}>
								{classifying ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : null}
								确认移动 ({selectedDocs.length} 份)
							</Button>
						</div>
					</div>
				</div>
			)}

			{/* Mandatory Cloud Upload Privacy Confirmation Modal */}
			{consentBatch && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
					<div className="w-full max-w-md rounded-xl border border-border bg-background p-5 shadow-2xl">
						<div className="flex items-center gap-2 text-sm font-semibold text-foreground">
							<ShieldAlertIcon className="size-4 text-amber-500" />
							<span>云端文档解析隐私确认</span>
						</div>
						<p className="mt-2 text-xs leading-relaxed text-muted-foreground">
							以下文件将被上传至第三方/远端解析服务进行处理，请确认您知晓并同意上传这些资料：
						</p>
						<div className="mt-3 rounded-md border border-border bg-muted/40 p-2.5 text-xs">
							<div className="text-[11px] text-muted-foreground">目标解析服务地址</div>
							<div className="mt-0.5 break-all font-mono text-foreground">
								{consentBatch.endpoint || "（未配置地址）"}
							</div>
							<div className="mt-2 text-[11px] text-muted-foreground">
								待上传文件（共 {consentBatch.docs.length} 份）
							</div>
							<ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto text-[11px]">
								{consentBatch.docs.map((d) => (
									<li key={d.id} className="truncate">
										• {d.originalFilename} ({formatBytes(d.sizeBytes)})
									</li>
								))}
							</ul>
						</div>
						<div className="mt-4 flex items-center justify-end gap-2">
							<Button type="button" size="sm" variant="ghost" onClick={() => setConsentBatch(null)}>
								取消
							</Button>
							<Button
								type="button"
								size="sm"
								disabled={!consentBatch.endpoint}
								onClick={() => {
									const batch = consentBatch;
									setConsentBatch(null);
									void executeParseBatch(batch.docs, batch.options, true, batch.forceReparse);
								}}
							>
								我同意上传并开始解析
							</Button>
						</div>
					</div>
				</div>
			)}

			<StorageDialog
				open={storageOpen}
				onClose={() => setStorageOpen(false)}
				onChanged={() => {
					void fetchLibrary();
					if (activeDocId) void fetchDocDetail(activeDocId);
				}}
				onError={(msg) => setNotice({ kind: "err", text: msg })}
				onSuccess={(msg) => setNotice({ kind: "ok", text: msg })}
			/>
			<CourseImportModal
				open={courseImportOpen}
				existingCourseNames={courses.map((c) => c.name)}
				onClose={() => setCourseImportOpen(false)}
				onImported={({ createdCount, skippedCount }) => {
					void fetchLibrary();
					setNotice({
						kind: "ok",
						text: skippedCount > 0
							? `已导入 ${createdCount} 门课程，跳过 ${skippedCount} 门已存在课程。`
							: `已成功导入 ${createdCount} 门课程。`,
					});
				}}
			/>

			{renamingDoc && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
					onClick={() => { if (!renamingBusy) setRenamingDoc(null); }}
				>
					<div
						className="w-full max-w-sm rounded-xl border border-border bg-background p-5 shadow-2xl"
						onClick={(e) => e.stopPropagation()}
					>
						<h3 className="text-sm font-semibold">重命名教材标题</h3>
						<Input
							value={renamingDoc.title}
							onChange={(e) => setRenamingDoc((prev) => (prev ? { ...prev, title: e.target.value } : null))}
							onKeyDown={(e) => {
								if (e.key === "Enter") void handleRenameDoc();
								if (e.key === "Escape" && !renamingBusy) setRenamingDoc(null);
							}}
							className="mt-3 h-8 text-xs"
							autoFocus
						/>
						<div className="mt-4 flex justify-end gap-2">
							<Button type="button" size="sm" variant="ghost" disabled={renamingBusy} onClick={() => setRenamingDoc(null)}>
								取消
							</Button>
							<Button type="button" size="sm" disabled={renamingBusy || !renamingDoc.title.trim()} onClick={() => void handleRenameDoc()}>
								{renamingBusy ? "保存中…" : "保存"}
							</Button>
						</div>
					</div>
				</div>
			)}

			{/* In-app Two-Step Confirmation Modal for Delete & Purge Original PDF */}
			{confirmAction && (
				<div
					role="dialog"
					aria-modal="true"
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
					onClick={() => { if (!confirmBusy) setConfirmAction(null); }}
				>
					<div
						className="lh-glass-menu w-full max-w-md p-5"
						onClick={(e) => e.stopPropagation()}
					>
						<div className="flex items-start justify-between gap-2">
							<div className="flex items-center gap-2 text-sm font-semibold text-foreground">
								<AlertTriangleIcon
									className={cn(
										"size-4 shrink-0",
										confirmAction.kind === "purge_original" ? "text-amber-500" : "text-destructive",
									)}
								/>
								<span>
									{confirmAction.kind === "delete_single"
										? "确认删除资料"
										: confirmAction.kind === "delete_batch"
											? "确认批量删除资料"
											: "仅删除原 PDF 释放空间"}
								</span>
							</div>
							<button
								type="button"
								disabled={confirmBusy}
								onClick={() => setConfirmAction(null)}
								aria-label="关闭弹窗"
								className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-50"
							>
								<XIcon className="size-4" />
							</button>
						</div>

						{confirmAction.kind === "delete_single" && (
							<div className="mt-3 space-y-2 text-xs leading-relaxed text-muted-foreground">
								<p>
									即将永久删除资料
									<span className="mx-1 font-medium text-foreground">《{confirmAction.doc.title}》</span>。
								</p>
								<p className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
									此操作将同时删除该资料的原始文件以及全部已解析的 Markdown、章节、图表与检索索引，且无法恢复。
								</p>
							</div>
						)}

						{confirmAction.kind === "delete_batch" && (
							<div className="mt-3 space-y-2 text-xs leading-relaxed text-muted-foreground">
								<p>
									即将永久删除已选中的
									<span className="mx-1 font-semibold text-foreground">{confirmAction.docs.length} 份资料</span>。
								</p>
								{confirmAction.docs.length > 0 && (
									<ul className="max-h-28 space-y-0.5 overflow-y-auto rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px] text-foreground">
										{confirmAction.docs.slice(0, 6).map((d) => (
											<li key={d.id} className="truncate">• {d.title}</li>
										))}
										{confirmAction.docs.length > 6 && (
											<li className="text-muted-foreground">… 等共 {confirmAction.docs.length} 份资料</li>
										)}
									</ul>
								)}
								<p className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-[11px] text-destructive">
									此操作将同时删除上述资料的原始文件与已解析的 Markdown、图表与检索索引，且无法恢复。
								</p>
							</div>
						)}

						{(confirmAction.kind === "delete_single" || confirmAction.kind === "delete_batch") && (
							<div className="mt-3 space-y-1.5 text-xs">
								<div className="text-[11px] font-medium text-foreground">删除范围</div>
								<label
									className={cn(
										"flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors",
										deleteScope === "local_only"
											? "border-primary/50 bg-primary/8 text-foreground"
											: "border-border bg-muted/30 text-muted-foreground hover:bg-muted/50",
									)}
								>
									<input
										type="radio"
										name="lh-delete-scope"
										value="local_only"
										checked={deleteScope === "local_only"}
										onChange={() => setDeleteScope("local_only")}
										className="mt-0.5 shrink-0"
									/>
									<div>
										<div className="font-medium text-foreground">
											仅本机移除（下次同步不再拉回）
										</div>
										<div className="text-[11px] text-muted-foreground">
											保留其他设备与云端备份，仅释放当前设备空间。
										</div>
									</div>
								</label>
								<label
									className={cn(
										"flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 transition-colors",
										deleteScope === "all_devices"
											? "border-destructive/50 bg-destructive/10 text-foreground"
											: "border-border bg-muted/30 text-muted-foreground hover:bg-muted/50",
									)}
								>
									<input
										type="radio"
										name="lh-delete-scope"
										value="all_devices"
										checked={deleteScope === "all_devices"}
										onChange={() => setDeleteScope("all_devices")}
										className="mt-0.5 shrink-0"
									/>
									<div>
										<div className="font-medium text-destructive">
											所有设备删除（同步删除云端）
										</div>
										<div className="text-[11px] text-muted-foreground">
											写入同步删除标记，其他已配对设备同步时也会一并移除。
										</div>
									</div>
								</label>
							</div>
						)}

						{confirmAction.kind === "purge_original" && (
							<div className="mt-3 space-y-2 text-xs leading-relaxed text-muted-foreground">
								<p>
									将清理
									<span className="mx-1 font-medium text-foreground">《{confirmAction.doc.title}》</span>
									的原始 PDF 文件，预计可释放约
									<span className="mx-1 font-mono font-semibold text-foreground">
										{formatBytes(confirmAction.doc.sizeBytes)}
									</span>
									存储空间。
								</p>
								<div className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
									已解析的 Markdown 正文、章节大纲、提取图表与全文检索索引均完整保留，不影响阅读与 AI 教学。
								</div>
								<p className="text-[11px] text-muted-foreground">
									注意：清理后将无法使用「对照原页」「下载原文件」或「重新解析」。
								</p>
							</div>
						)}

						<div className="mt-5 flex items-center justify-end gap-2">
							<Button
								type="button"
								size="sm"
								variant="ghost"
								disabled={confirmBusy}
								onClick={() => setConfirmAction(null)}
							>
								取消
							</Button>
							<Button
								type="button"
								size="sm"
								variant="destructive"
								disabled={confirmBusy}
								onClick={() => void executeConfirmAction()}
							>
								{confirmBusy && <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />}
								{confirmAction.kind === "delete_single"
									? "确认删除"
									: confirmAction.kind === "delete_batch"
										? `确认删除 (${confirmAction.docs.length} 份)`
										: "确认清理原 PDF"}
							</Button>
						</div>
					</div>
				</div>
			)}

			<SyncDialog
				open={syncOpen}
				uploadChunked={uploadLargeFileChunked}
				onClose={() => setSyncOpen(false)}
				onChanged={() => {
					void fetchLibrary();
					if (activeDocId) void fetchDocDetail(activeDocId);
				}}
				onError={(msg) => setNotice({ kind: "err", text: msg })}
				onSuccess={(msg) => setNotice({ kind: "ok", text: msg })}
			/>
		</div>
	);
}
