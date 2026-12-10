"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ArrowLeftIcon,
	BookOpenIcon,
	CheckSquareIcon,
	DownloadIcon,
	FileArchiveIcon,
	FileTextIcon,
	FolderInputIcon,
	FolderPlusIcon,
	ImageIcon,
	ListTreeIcon,
	Loader2Icon,
	PlayIcon,
	RefreshCwIcon,
	SearchIcon,
	SettingsIcon,
	ShieldAlertIcon,
	SquareIcon,
	Trash2Icon,
	UploadIcon,
	XCircleIcon,
	XIcon,
} from "lucide-react";
import {
	DEFAULT_LIBRARY_PARSER_SETTINGS,
	isRemoteParserProvider,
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
	type ParseJobState,
} from "@/src/core";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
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

interface DocDetailState {
	document: LibraryDocument;
	chapters: LibraryChapter[];
	figures: LibraryFigure[];
	jobs: LibraryParseJob[];
	markdown: string | null;
}

export function LibraryView() {
	const settingsDialog = useSettingsDialog();
	const [courses, setCourses] = useState<LibraryCourse[]>([]);
	const [documents, setDocuments] = useState<LibraryDocument[]>([]);
	const [jobs, setJobs] = useState<LibraryParseJob[]>([]);
	const [parserSettings, setParserSettings] = useState<LibraryParserSettings>({ ...DEFAULT_LIBRARY_PARSER_SETTINGS });

	const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null); // null = all, "__unfiled__" = unfiled
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const [activeDocId, setActiveDocId] = useState<string | null>(null);
	const [docDetail, setDocDetail] = useState<DocDetailState | null>(null);
	const [detailTab, setDetailTab] = useState<"markdown" | "outline" | "figures" | "jobs">("markdown");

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
		if (activeDocId) void fetchDocDetail(activeDocId);
		else setDocDetail(null);
	}, [activeDocId, fetchDocDetail]);

	// Poll every 2s while parse jobs are active.
	useEffect(() => {
		if (!hasActiveJobs) return;
		const timer = setInterval(() => {
			void fetchLibrary();
			if (activeDocId) void fetchDocDetail(activeDocId);
		}, 2000);
		return () => clearInterval(timer);
	}, [hasActiveJobs, fetchLibrary, fetchDocDetail, activeDocId]);

	// Wire layered Android system Back gesture: Privacy modal -> Search hits -> Full-screen doc preview.
	useEffect(() => {
		const win = window as Window & { __lhHandleAndroidBack?: () => boolean };
		const handler = () => {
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
	}, [consentBatch, showMobileJobs, activeDocId, searchHits]);

	const effectiveCourseId = selectedCourseId && selectedCourseId !== "__unfiled__" ? selectedCourseId : null;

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

	const handleDeleteDocs = async (ids: string[]) => {
		for (const id of ids) {
			await fetch(`/api/library/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
		}
		setSelectedIds((prev) => {
			const next = new Set(prev);
			for (const id of ids) next.delete(id);
			return next;
		});
		if (activeDocId && ids.includes(activeDocId)) setActiveDocId(null);
		await fetchLibrary();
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

	const selectedDocs = useMemo(
		() => documents.filter((d) => selectedIds.has(d.id)),
		[documents, selectedIds],
	);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground">
			{/* Top Header */}
			<header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
				<div className="flex items-center gap-2">
					<BookOpenIcon className="size-4 text-muted-foreground" />
					<h1 className="text-sm font-semibold">课程资料库（Course Library）</h1>
					<span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
						{documents.length} 份资料
					</span>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<select
						aria-label="选择解析供应商"
						value={parseProviderOverride || parserSettings.defaultProvider}
						onChange={(e) => setParseProviderOverride(e.target.value as BuiltinParserProviderId)}
						className="h-8 rounded-md border border-input bg-background px-2 text-xs"
					>
						<option value="native">本地原生解析</option>
						<option value="mineru-cloud">MinerU 官方云端</option>
						<option value="mineru-custom">自定义 MinerU 服务</option>
						<option value="mineru-zip">MinerU ZIP 导入</option>
					</select>

					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={importing}
						onClick={() => fileInputRef.current?.click()}
						className="h-8 text-xs"
					>
						{importing ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <UploadIcon className="mr-1.5 size-3.5" />}
						导入文件
					</Button>
					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={importing}
						onClick={() => void handleImportFolder()}
						className="h-8 text-xs"
					>
						<FolderInputIcon className="mr-1.5 size-3.5" />
						导入文件夹
					</Button>
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={importing}
						onClick={() => zipInputRef.current?.click()}
						className="h-8 text-xs"
					>
						<FileArchiveIcon className="mr-1.5 size-3.5" />
						导入 MinerU ZIP
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() => settingsDialog.open("library")}
						className="h-8 text-xs"
					>
						<SettingsIcon className="mr-1 size-3.5" />
						解析设置
					</Button>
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
							onClick={() => setSelectedCourseId(null)}
							className={cn(
								"shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors",
								selectedCourseId === null ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
							)}
						>
							全部资料
						</button>
						<button
							type="button"
							onClick={() => setSelectedCourseId("__unfiled__")}
							className={cn(
								"shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors",
								selectedCourseId === "__unfiled__" ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
							)}
						>
							未分类
						</button>
						{courses.map((c) => (
							<button
								key={c.id}
								type="button"
								onClick={() => setSelectedCourseId(c.id)}
								className={cn(
									"shrink-0 rounded-full px-2.5 py-1 text-[11px] transition-colors",
									selectedCourseId === c.id ? "bg-foreground text-background font-medium" : "bg-muted text-muted-foreground",
								)}
							>
								{c.name}
							</button>
						))}
						<button
							type="button"
							onClick={() => setShowMobileCourseInput((v) => !v)}
							className="shrink-0 rounded-full border border-dashed border-border px-2.5 py-1 text-[11px] text-muted-foreground"
						>
							+ 新建课程
						</button>
					</div>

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
							onClick={() => setSelectedCourseId(null)}
							className={cn(
								"flex w-full items-center justify-between rounded px-2 py-1.5 text-left transition-colors",
								selectedCourseId === null ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
							)}
						>
							<span>全部资料</span>
						</button>
						<button
							type="button"
							onClick={() => setSelectedCourseId("__unfiled__")}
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
									onClick={() => setSelectedCourseId(c.id)}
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

				{/* Center: Search Results OR Document List (hidden on mobile when previewing a doc full-screen) */}
				<section className={cn("flex min-h-0 flex-1 flex-col overflow-hidden md:border-r md:border-border", docDetail ? "hidden md:flex" : "flex")}>
					{selectedDocs.length > 0 && (
						<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-accent/40 px-3 py-2 text-xs">
							<span>已选择 {selectedDocs.length} 份资料</span>
							<div className="flex items-center gap-1.5">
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
									onClick={() => void handleDeleteDocs(selectedDocs.map((d) => d.id))}
									className="h-7 text-xs"
								>
									<Trash2Icon className="mr-1 size-3" /> 批量删除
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
											onClick={() => { setActiveDocId(hit.docId); setDetailTab("markdown"); }}
											className="block w-full rounded-md border border-border p-3 text-left transition-colors hover:bg-accent/50"
										>
											<div className="flex items-center justify-between gap-2 text-xs font-medium">
												<span className="truncate">{hit.docTitle}</span>
												<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">P.{hit.pageNo}</span>
											</div>
											{hit.chapterTitle && (
												<div className="mt-0.5 text-[11px] text-muted-foreground">{hit.chapterTitle}</div>
											)}
											<p className="mt-1 line-clamp-3 text-xs text-foreground/80">{hit.snippet}</p>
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
						) : (
							<div className="space-y-2">
								{documents.map((doc) => {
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
													<FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
													<span className="truncate text-xs font-medium text-foreground">{doc.title}</span>
													<span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", badge.cls)}>
														{badge.label}
													</span>
													{doc.pageCount > 0 && (
														<span className="text-[10px] text-muted-foreground">{doc.pageCount} 页</span>
													)}
												</div>
												<div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
													<span className="truncate">{doc.originalFilename}</span>
													<span>{formatBytes(doc.sizeBytes)}</span>
													{doc.folder && <span className="rounded bg-muted px-1">/{doc.folder}</span>}
													{doc.activeProvider && <span className="font-mono text-[10px]">{doc.activeProvider}</span>}
												</div>
											</div>

											<div className="flex shrink-0 items-center gap-1">
												<Button
													type="button"
													size="sm"
													variant="secondary"
													onClick={() => requestParseDocs([doc], doc.parseStatus === "parsed")}
													className="h-7 px-2 text-[11px]"
												>
													<PlayIcon className="mr-1 size-3" />
													{doc.parseStatus === "parsed" ? "重新解析" : "解析"}
												</Button>
												<Button
													type="button"
													size="sm"
													variant="ghost"
													onClick={() => void handleDeleteDocs([doc.id])}
													aria-label="删除资料"
													className="h-7 px-1.5 text-muted-foreground hover:text-destructive"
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

				{/* Right Pane: Multimodal Document Detail & Preview (full-screen on mobile portrait) */}
				{docDetail && (
					<aside className="flex min-h-0 flex-1 w-full flex-col overflow-hidden bg-background md:flex-none md:w-[46%]">
						<div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5 md:px-4">
							<div className="flex min-w-0 items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => setActiveDocId(null)}
									className="h-7 shrink-0 px-1.5 text-xs md:hidden"
									aria-label="返回资料列表"
								>
									<ArrowLeftIcon className="mr-0.5 size-4" /> 返回
								</Button>
								<div className="min-w-0">
									<h2 className="truncate text-xs font-semibold">{docDetail.document.title}</h2>
									<p className="truncate font-mono text-[10px] text-muted-foreground">
										ID: {docDetail.document.id} · SHA256: {docDetail.document.sha256.slice(0, 12)}…
									</p>
								</div>
							</div>
							<div className="flex items-center gap-1">
								<a
									href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/learning-path?download=1`}
									title="导出 Learning Paths / Architect 课程规划资料包"
									className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[11px] hover:bg-accent"
								>
									<ListTreeIcon className="size-3" /> 学习路径包
								</a>
								{docDetail.markdown !== null && (
									<a
										href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/export?format=markdown`}
										className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[11px] hover:bg-accent"
									>
										<DownloadIcon className="size-3" /> MD
									</a>
								)}
								<a
									href={`/api/library/documents/${encodeURIComponent(docDetail.document.id)}/export?format=original`}
									className="inline-flex h-7 items-center gap-1 rounded border border-border px-2 text-[11px] hover:bg-accent"
								>
									<DownloadIcon className="size-3" /> 原文件
								</a>
								<Button type="button" size="sm" variant="ghost" onClick={() => setActiveDocId(null)} className="h-7 px-1.5">
									<XIcon className="size-4" />
								</Button>
							</div>
						</div>

						<div className="flex items-center gap-1 border-b border-border px-3 py-1.5 text-xs">
							{([
								{ id: "markdown", label: "Markdown 预览", icon: FileTextIcon },
								{ id: "outline", label: `章节 (${docDetail.chapters.length})`, icon: ListTreeIcon },
								{ id: "figures", label: `图表 (${docDetail.figures.length})`, icon: ImageIcon },
								{ id: "jobs", label: `任务 (${docDetail.jobs.length})`, icon: RefreshCwIcon },
							] as const).map((t) => {
								const Icon = t.icon;
								return (
									<button
										key={t.id}
										type="button"
										onClick={() => setDetailTab(t.id)}
										className={cn(
											"inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] transition-colors",
											detailTab === t.id ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50",
										)}
									>
										<Icon className="size-3" /> {t.label}
									</button>
								);
							})}
						</div>

						<div className="flex-1 overflow-y-auto p-4 text-xs">
							{detailTab === "markdown" && (
								docDetail.markdown ? (
									<div className="space-y-3 whitespace-pre-wrap break-words font-sans leading-relaxed">
										{docDetail.markdown.slice(0, 60_000).split(/(!\[[^\]]*\]\([^)]+\))/).map((segment, i) => {
											const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(segment);
											if (imgMatch) {
												return (
													<figure key={i} className="my-2 rounded-md border border-border bg-muted/20 p-2">
														{/* eslint-disable-next-line @next/next/no-img-element */}
														<img
															src={imgMatch[2]}
															alt={imgMatch[1] || "教材插图"}
															loading="lazy"
															className="max-h-72 max-w-full rounded object-contain"
														/>
														{imgMatch[1] && (
															<figcaption className="mt-1 text-[11px] text-muted-foreground">{imgMatch[1]}</figcaption>
														)}
													</figure>
												);
											}
											return <span key={i}>{segment}</span>;
										})}
										{docDetail.markdown.length > 60_000 && (
											<p className="rounded bg-muted px-3 py-2 text-[11px] text-muted-foreground">
												预览已截断前 60,000 字符；完整内容已建立索引供 Agent 按章节和页码读取，也可点击右上角「MD」导出全文。
											</p>
										)}
									</div>
								) : (
									<p className="py-8 text-center text-muted-foreground">该文档尚未解析，点击「解析」开始处理。</p>
								)
							)}

							{detailTab === "outline" && (
								docDetail.chapters.length === 0 ? (
									<p className="py-8 text-center text-muted-foreground">暂无章节大纲。</p>
								) : (
									<ul className="space-y-1">
										{docDetail.chapters.map((ch) => (
											<li
												key={ch.id}
												style={{ paddingLeft: `${(ch.level - 1) * 12}px` }}
												className="flex items-center justify-between gap-2 rounded px-2 py-1 hover:bg-accent/50"
											>
												<span className="truncate">{ch.title}</span>
												{ch.pageStart !== null && (
													<span className="shrink-0 font-mono text-[10px] text-muted-foreground">
														P.{ch.pageStart}{ch.pageEnd && ch.pageEnd !== ch.pageStart ? `–${ch.pageEnd}` : ""}
													</span>
												)}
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
												<div key={fig.id} className="rounded-md border border-border bg-muted/20 p-2">
													<div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
														<span className="uppercase">{fig.kind}</span>
														{fig.pageNo !== null && <span className="font-mono">PDF P.{fig.pageNo}</span>}
													</div>
													{/* eslint-disable-next-line @next/next/no-img-element */}
													<img src={src} alt={fig.caption || fig.id} loading="lazy" className="max-h-48 w-full rounded object-contain bg-background" />
													{fig.caption && <p className="mt-1.5 line-clamp-2 text-[11px]">{fig.caption}</p>}
												</div>
											);
										})}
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
					</aside>
				)}
			</div>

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
		</div>
	);
}
