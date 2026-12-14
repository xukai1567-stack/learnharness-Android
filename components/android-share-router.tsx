"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
	BookOpenIcon,
	CalendarDaysIcon,
	CheckIcon,
	FileTextIcon,
	FolderPlusIcon,
	ImageIcon,
	Loader2Icon,
	PlusIcon,
	RotateCcwIcon,
	SparklesIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import {
	formatLocalDate,
	isValidExamDate,
	quoteFilePath,
	type ExtractedCourseDraft,
	type ExtractedExamDraft,
	type LibraryCourse,
} from "@/src/core";
import { SidebarToggle } from "@/components/sidebar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface ShareFileEntry {
	name: string;
	mimeType: string;
	size: number;
	relPath: string;
}

interface ShareBatch {
	id: string;
	kind: "pdf" | "images" | "text";
	createdAt: string;
	text?: string;
	files: ShareFileEntry[];
}

interface ExamReviewRow extends ExtractedExamDraft {
	key: string;
	checked: boolean;
}

interface CourseReviewRow extends ExtractedCourseDraft {
	key: string;
	checked: boolean;
}

function formatFileSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const DEFAULT_IMAGE_TUTOR_PROMPT = "请帮我分析我分享的这几张图片并解答其中的问题。";

export type ShareUploadValidationResult =
	| { ok: true; paths: string[] }
	| { ok: false; error: string };

export function validateUploadedSharePaths(
	expectedCount: number,
	returnedPaths: unknown,
): ShareUploadValidationResult {
	if (!Number.isInteger(expectedCount) || expectedCount <= 0) {
		return { ok: false, error: "没有可上传的分享图片。" };
	}
	if (!Array.isArray(returnedPaths)) {
		return { ok: false, error: "图片上传失败：服务端未返回有效的附件路径，原分享图片已保留，请重试。" };
	}
	const validPaths = returnedPaths
		.filter((p): p is string => typeof p === "string")
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
	if (validPaths.length === 0) {
		return { ok: false, error: "图片上传失败：未收到任何有效附件路径，原分享图片已保留，请重试。" };
	}
	if (validPaths.length < expectedCount) {
		return {
			ok: false,
			error: `部分图片上传未完成（仅成功 ${validPaths.length}/${expectedCount} 张），原分享图片已保留，请重试。`,
		};
	}
	if (validPaths.length > expectedCount) {
		return {
			ok: false,
			error: `上传返回数量异常（返回 ${validPaths.length} 项，预期 ${expectedCount} 张），原分享图片已保留，请重试。`,
		};
	}
	return { ok: true, paths: validPaths };
}

export type ShareAskAiUploadResult =
	| { ok: true; paths: string[]; prompt: string }
	| { ok: false; error: string };

export async function uploadShareImagesForAi(
	currentBatch: Pick<ShareBatch, "id" | "files">,
	deps: {
		fetchImpl?: typeof globalThis.fetch;
		buildFormData?: (batch: Pick<ShareBatch, "id" | "files">) => Promise<FormData>;
	} = {},
): Promise<ShareAskAiUploadResult> {
	const fetchFn = deps.fetchImpl ?? ((...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args));
	const expectedCount = currentBatch.files.length;
	if (expectedCount <= 0) {
		return { ok: false, error: "没有可上传的分享图片。" };
	}

	try {
		let form: FormData;
		if (deps.buildFormData) {
			form = await deps.buildFormData(currentBatch);
		} else {
			form = new FormData();
			for (let i = 0; i < expectedCount; i++) {
				const entry = currentBatch.files[i]!;
				const res = await fetchFn(
					`/api/android/share/${encodeURIComponent(currentBatch.id)}/file/${i}`,
					{ cache: "no-store" },
				);
				if (!res.ok) {
					return { ok: false, error: `读取分享文件「${entry.name}」失败，原分享图片已保留，请重试。` };
				}
				const blob = await res.blob();
				const file = new File([blob], entry.name || `shared-${i}`, {
					type: entry.mimeType || blob.type || "application/octet-stream",
				});
				form.append("files", file);
			}
		}

		const uploadRes = await fetchFn("/api/android/attachments", {
			method: "POST",
			body: form,
		});
		const uploadData = (await uploadRes.json().catch(() => ({}))) as {
			paths?: unknown;
			error?: string;
		};
		if (!uploadRes.ok) {
			return {
				ok: false,
				error: uploadData.error || `上传分享图片失败 (${uploadRes.status})，原分享图片已保留，请重试。`,
			};
		}

		const validation = validateUploadedSharePaths(expectedCount, uploadData.paths);
		if (!validation.ok) {
			return validation;
		}

		const quoted = validation.paths
			.map((p) => {
				try {
					return quoteFilePath(p);
				} catch {
					return "";
				}
			})
			.filter(Boolean);
		if (quoted.length !== expectedCount) {
			return {
				ok: false,
				error: "部分上传图片路径格式无效，原分享图片已保留，请重试。",
			};
		}

		const prompt = `${quoted.join(" ")}\n${DEFAULT_IMAGE_TUTOR_PROMPT}`;
		await fetchFn(`/api/android/share/${encodeURIComponent(currentBatch.id)}`, {
			method: "DELETE",
		}).catch(() => {});

		return { ok: true, paths: validation.paths, prompt };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : "上传分享图片失败，原分享图片已保留，请重试。",
		};
	}
}

export function AndroidShareRouter({ initialShareId }: { initialShareId: string }) {
	const router = useRouter();
	const [shareId, setShareId] = useState(initialShareId);
	const [batch, setBatch] = useState<ShareBatch | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [courses, setCourses] = useState<LibraryCourse[]>([]);
	const [selectedCourseId, setSelectedCourseId] = useState<string>("");
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [askAiFailed, setAskAiFailed] = useState(false);

	// Image review modes
	const [reviewMode, setReviewMode] = useState<"none" | "exams" | "courses">("none");
	const [examRows, setExamRows] = useState<ExamReviewRow[]>([]);
	const [courseRows, setCourseRows] = useState<CourseReviewRow[]>([]);

	const textRedirectedRef = useRef(false);

	useEffect(() => {
		if (initialShareId) {
			setShareId(initialShareId);
			return;
		}
		if (typeof window !== "undefined") {
			const qs = new URLSearchParams(window.location.search);
			const idFromUrl = qs.get("id")?.trim() ?? "";
			if (idFromUrl) setShareId(idFromUrl);
		}
	}, [initialShareId]);

	const loadCourses = useCallback(async () => {
		try {
			const res = await fetch("/api/library/courses", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { courses?: LibraryCourse[] };
			if (Array.isArray(data.courses)) {
				setCourses(data.courses);
			}
		} catch {
			// Non-fatal: course list is optional.
		}
	}, []);

	useEffect(() => {
		if (!shareId) {
			setLoading(false);
			setError("缺少分享 ID，请重新从其他应用分享到 LearnHarness。");
			return;
		}
		let cancelled = false;
		setLoading(true);
		setError(null);

		void (async () => {
			try {
				const res = await fetch(`/api/android/share/${encodeURIComponent(shareId)}`, {
					cache: "no-store",
				});
				if (!res.ok) {
					const data = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(res.status === 404 ? "分享内容已过期或已被处理。" : (data.error || "加载分享内容失败"));
				}
				const data = (await res.json()) as { batch?: ShareBatch };
				if (cancelled) return;
				if (!data.batch) {
					throw new Error("分享内容格式无效。");
				}
				setBatch(data.batch);
				if (data.batch.kind === "pdf" || data.batch.kind === "images") {
					void loadCourses();
				}
			} catch (e) {
				if (cancelled) return;
				setError(e instanceof Error ? e.message : "加载分享内容失败");
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [shareId, loadCourses]);

	// Smart route: text -> delete batch (fire-and-forget) & redirect to /?topic=...
	useEffect(() => {
		if (!batch || batch.kind !== "text" || textRedirectedRef.current) return;
		textRedirectedRef.current = true;
		void fetch(`/api/android/share/${encodeURIComponent(batch.id)}`, { method: "DELETE" }).catch(() => {});
		router.replace(`/?topic=${encodeURIComponent(batch.text || "")}`);
	}, [batch, router]);

	const fetchStagedFilesAsFormData = useCallback(
		async (currentBatch: ShareBatch, fieldName: "files" | "images", maxCount = 5): Promise<FormData> => {
			const form = new FormData();
			const targets = currentBatch.files.slice(0, maxCount);
			for (let i = 0; i < targets.length; i++) {
				const entry = targets[i]!;
				const res = await fetch(
					`/api/android/share/${encodeURIComponent(currentBatch.id)}/file/${i}`,
					{ cache: "no-store" },
				);
				if (!res.ok) {
					throw new Error(`读取分享文件「${entry.name}」失败`);
				}
				const blob = await res.blob();
				const file = new File([blob], entry.name || `shared-${i}`, {
					type: entry.mimeType || blob.type || "application/octet-stream",
				});
				form.append(fieldName, file);
			}
			return form;
		},
		[],
	);

	const handleDiscard = useCallback(async () => {
		if (!batch) {
			router.replace("/");
			return;
		}
		setBusyAction("discard");
		try {
			await fetch(`/api/android/share/${encodeURIComponent(batch.id)}`, { method: "DELETE" }).catch(() => {});
		} finally {
			router.replace("/");
		}
	}, [batch, router]);

	const handleImportPdfs = useCallback(
		async (startParse: boolean) => {
			if (!batch) return;
			setBusyAction(startParse ? "pdf-parse" : "pdf-import");
			setActionError(null);
			try {
				const res = await fetch(`/api/android/share/${encodeURIComponent(batch.id)}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "import_library",
						courseId: selectedCourseId || null,
						startParse,
					}),
				});
				const data = (await res.json().catch(() => ({}))) as {
					docIds?: string[];
					firstDocId?: string | null;
					error?: string;
				};
				if (!res.ok) {
					throw new Error(data.error || "导入 PDF 失败");
				}
				const target = data.firstDocId
					? `/library?docId=${encodeURIComponent(data.firstDocId)}`
					: "/library";
				router.replace(target);
			} catch (e) {
				setActionError(e instanceof Error ? e.message : "导入 PDF 失败");
				setBusyAction(null);
			}
		},
		[batch, selectedCourseId, router],
	);

	const handleAskAiWithImages = useCallback(async () => {
		if (!batch) return;
		setBusyAction("ask-ai");
		setActionError(null);
		setAskAiFailed(false);
		const result = await uploadShareImagesForAi(batch);
		if (!result.ok) {
			setActionError(result.error);
			setAskAiFailed(true);
			setBusyAction(null);
			return;
		}
		router.replace(`/?topic=${encodeURIComponent(result.prompt)}`);
	}, [batch, router]);

	const handleExtractExams = useCallback(async () => {
		if (!batch) return;
		setBusyAction("extract-exams");
		setActionError(null);
		setAskAiFailed(false);
		try {
			const form = await fetchStagedFilesAsFormData(batch, "images", 5);
			const res = await fetch("/api/exams/extract-from-image", {
				method: "POST",
				body: form,
			});
			const data = (await res.json().catch(() => ({}))) as {
				exams?: ExtractedExamDraft[];
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || "识图提取考试失败");
			}
			const list = Array.isArray(data.exams) ? data.exams : [];
			const today = formatLocalDate();
			const rows: ExamReviewRow[] = list.length > 0
				? list.map((item, idx) => ({
					key: `exam-${Date.now()}-${idx}`,
					checked: true,
					title: item.title ?? "",
					date: item.date && isValidExamDate(item.date) ? item.date : today,
					time: item.time ?? "",
					location: item.location ?? "",
					notes: item.notes ?? "",
					courseId: item.courseId ?? null,
					courseName: item.courseName,
				}))
				: [{
					key: `exam-${Date.now()}-0`,
					checked: true,
					title: "",
					date: today,
					time: "",
					location: "",
					notes: "",
					courseId: null,
				}];
			setExamRows(rows);
			setReviewMode("exams");
			if (list.length === 0) {
				setActionError("未在图片中识别到考试信息，你可以手动补充后导入。");
			}
		} catch (e) {
			setActionError(e instanceof Error ? e.message : "识图提取考试失败");
		} finally {
			setBusyAction(null);
		}
	}, [batch, fetchStagedFilesAsFormData]);

	const handleConfirmExams = useCallback(async () => {
		if (!batch) return;
		const selected = examRows
			.filter((r) => r.checked && r.title.trim() && isValidExamDate(r.date.trim()))
			.map((r) => ({
				title: r.title.trim(),
				date: r.date.trim(),
				...(r.time?.trim() ? { time: r.time.trim() } : {}),
				...(r.location?.trim() ? { location: r.location.trim() } : {}),
				...(r.notes?.trim() ? { notes: r.notes.trim() } : {}),
				courseId: r.courseId || null,
			}));

		if (selected.length === 0) {
			setActionError("请至少勾选一条包含有效名称与日期（YYYY-MM-DD）的考试。");
			return;
		}

		setBusyAction("confirm-exams");
		setActionError(null);
		try {
			const res = await fetch("/api/exams", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ exams: selected }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				throw new Error(data.error || "导入考试失败");
			}
			await fetch(`/api/android/share/${encodeURIComponent(batch.id)}`, { method: "DELETE" }).catch(() => {});
			router.replace("/exams");
		} catch (e) {
			setActionError(e instanceof Error ? e.message : "导入考试失败");
			setBusyAction(null);
		}
	}, [batch, examRows, router]);

	const handleExtractCourses = useCallback(async () => {
		if (!batch) return;
		setBusyAction("extract-courses");
		setActionError(null);
		setAskAiFailed(false);
		try {
			const form = await fetchStagedFilesAsFormData(batch, "images", 5);
			const res = await fetch("/api/library/courses/extract-from-image", {
				method: "POST",
				body: form,
			});
			const data = (await res.json().catch(() => ({}))) as {
				courses?: ExtractedCourseDraft[];
				error?: string;
			};
			if (!res.ok) {
				throw new Error(data.error || "识图提取课程失败");
			}
			const list = Array.isArray(data.courses) ? data.courses : [];
			const rows: CourseReviewRow[] = list.length > 0
				? list.map((item, idx) => ({
					key: `course-${Date.now()}-${idx}`,
					checked: true,
					name: item.name ?? "",
					description: item.description ?? "",
				}))
				: [{
					key: `course-${Date.now()}-0`,
					checked: true,
					name: "",
					description: "",
				}];
			setCourseRows(rows);
			setReviewMode("courses");
			if (list.length === 0) {
				setActionError("未在图片中识别到课程信息，你可以手动补充后导入。");
			}
		} catch (e) {
			setActionError(e instanceof Error ? e.message : "识图提取课程失败");
		} finally {
			setBusyAction(null);
		}
	}, [batch, fetchStagedFilesAsFormData]);

	const handleConfirmCourses = useCallback(async () => {
		if (!batch) return;
		const selected = courseRows
			.filter((r) => r.checked && r.name.trim())
			.map((r) => ({
				name: r.name.trim(),
				...(r.description?.trim() ? { description: r.description.trim() } : {}),
			}));

		if (selected.length === 0) {
			setActionError("请至少勾选一门有效的课程。");
			return;
		}

		setBusyAction("confirm-courses");
		setActionError(null);
		try {
			const res = await fetch("/api/library/courses", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ courses: selected }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) {
				throw new Error(data.error || "导入课程失败");
			}
			await fetch(`/api/android/share/${encodeURIComponent(batch.id)}`, { method: "DELETE" }).catch(() => {});
			router.replace("/library");
		} catch (e) {
			setActionError(e instanceof Error ? e.message : "导入课程失败");
			setBusyAction(null);
		}
	}, [batch, courseRows, router]);

	return (
		<div className="flex min-h-[100dvh] flex-col bg-background text-foreground">
			<header className="sticky top-0 z-20 flex items-center justify-between border-b border-border/60 bg-background/95 px-4 py-3 backdrop-blur">
				<div className="flex items-center gap-2">
					<SidebarToggle />
					<h1 className="text-base font-semibold">分享到 LearnHarness</h1>
				</div>
				{batch && batch.kind !== "text" && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={Boolean(busyAction)}
						onClick={() => void handleDiscard()}
						className="text-muted-foreground"
					>
						<XIcon className="mr-1 size-4" />
						取消
					</Button>
				)}
			</header>

			<main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-4 py-5 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
				{loading ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
						<Loader2Icon className="size-7 animate-spin" />
						<p className="text-sm">正在读取分享内容…</p>
					</div>
				) : error || !batch ? (
					<div className="rounded-xl border border-border/70 bg-card p-6 text-center shadow-sm">
						<p className="text-sm text-muted-foreground">{error || "未找到分享内容。"}</p>
						<div className="mt-4 flex flex-wrap justify-center gap-2">
							<Button type="button" onClick={() => router.replace("/")}>
								返回首页
							</Button>
							<Button type="button" variant="outline" onClick={() => router.replace("/library")}>
								前往资料库
							</Button>
						</div>
					</div>
				) : batch.kind === "text" ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
						<Loader2Icon className="size-7 animate-spin" />
						<p className="text-sm">正在跳转到 AI 导师…</p>
					</div>
				) : batch.kind === "pdf" ? (
					<section className="rounded-xl border border-border/70 bg-card p-5 shadow-sm">
						<div className="flex items-center gap-2.5">
							<div className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
								<FileTextIcon className="size-5" />
							</div>
							<div>
								<h2 className="text-base font-semibold">导入共享 PDF 到资料库</h2>
								<p className="text-xs text-muted-foreground">
									共 {batch.files.length} 个文件，可选择归属课程并立即开始解析
								</p>
							</div>
						</div>

						<ul className="mt-4 divide-y divide-border/60 rounded-lg border border-border/60 bg-background/50">
							{batch.files.map((file, idx) => (
								<li key={`${file.relPath}-${idx}`} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
									<div className="flex min-w-0 items-center gap-2.5">
										<FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
										<span className="truncate text-sm font-medium">{file.name}</span>
									</div>
									<span className="shrink-0 text-xs text-muted-foreground">
										{formatFileSize(file.size)}
									</span>
								</li>
							))}
						</ul>

						<div className="mt-4 space-y-1.5">
							<label htmlFor="share-pdf-course" className="text-xs font-medium text-muted-foreground">
								归属课程（可选）
							</label>
							<select
								id="share-pdf-course"
								value={selectedCourseId}
								onChange={(e) => setSelectedCourseId(e.target.value)}
								disabled={Boolean(busyAction)}
								className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
							>
								<option value="">未分类</option>
								{courses.map((course) => (
									<option key={course.id} value={course.id}>
										{course.name}
									</option>
								))}
							</select>
						</div>

						{actionError && (
							<div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
								{actionError}
							</div>
						)}

						<div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
							<Button
								type="button"
								className="flex-1"
								disabled={Boolean(busyAction)}
								onClick={() => void handleImportPdfs(true)}
							>
								{busyAction === "pdf-parse" ? (
									<Loader2Icon className="mr-1.5 size-4 animate-spin" />
								) : (
									<SparklesIcon className="mr-1.5 size-4" />
								)}
								导入并开始解析
							</Button>
							<Button
								type="button"
								variant="outline"
								className="flex-1"
								disabled={Boolean(busyAction)}
								onClick={() => void handleImportPdfs(false)}
							>
								{busyAction === "pdf-import" ? (
									<Loader2Icon className="mr-1.5 size-4 animate-spin" />
								) : (
									<BookOpenIcon className="mr-1.5 size-4" />
								)}
								仅导入资料库
							</Button>
						</div>
					</section>
				) : (
					<>
						<section className="rounded-xl border border-border/70 bg-card p-5 shadow-sm">
							<div className="flex items-center gap-2.5">
								<div className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
									<ImageIcon className="size-5" />
								</div>
								<div>
									<h2 className="text-base font-semibold">
										已接收 {batch.files.length} 张共享图片
									</h2>
									<p className="text-xs text-muted-foreground">
										请选择接下来的处理方式
									</p>
								</div>
							</div>

							<div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
								{batch.files.slice(0, 5).map((file, idx) => (
									<div
										key={`${file.relPath}-${idx}`}
										className="overflow-hidden rounded-lg border border-border/60 bg-muted/30"
									>
										<div className="aspect-[4/3] w-full overflow-hidden bg-muted">
											{/* eslint-disable-next-line @next/next/no-img-element */}
											<img
												src={`/api/android/share/${encodeURIComponent(batch.id)}/file/${idx}`}
												alt={file.name}
												className="h-full w-full object-cover"
											/>
										</div>
										<div className="flex items-center justify-between gap-1 px-2 py-1.5 text-[11px] text-muted-foreground">
											<span className="truncate">{file.name}</span>
											<span className="shrink-0">{formatFileSize(file.size)}</span>
										</div>
									</div>
								))}
							</div>

							<div className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
								<Button
									type="button"
									disabled={Boolean(busyAction)}
									onClick={() => void handleAskAiWithImages()}
									className="w-full"
								>
									{busyAction === "ask-ai" ? (
										<Loader2Icon className="mr-1.5 size-4 animate-spin" />
									) : (
										<SparklesIcon className="mr-1.5 size-4" />
									)}
									问 AI 导师
								</Button>
								<Button
									type="button"
									variant={reviewMode === "exams" ? "secondary" : "outline"}
									disabled={Boolean(busyAction)}
									onClick={() => void handleExtractExams()}
									className="w-full"
								>
									{busyAction === "extract-exams" ? (
										<Loader2Icon className="mr-1.5 size-4 animate-spin" />
									) : (
										<CalendarDaysIcon className="mr-1.5 size-4" />
									)}
									识别导入考试
								</Button>
								<Button
									type="button"
									variant={reviewMode === "courses" ? "secondary" : "outline"}
									disabled={Boolean(busyAction)}
									onClick={() => void handleExtractCourses()}
									className="w-full"
								>
									{busyAction === "extract-courses" ? (
										<Loader2Icon className="mr-1.5 size-4 animate-spin" />
									) : (
										<FolderPlusIcon className="mr-1.5 size-4" />
									)}
									识别导入课程
								</Button>
							</div>

							{actionError && (
								<div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
									<span className="min-w-0 flex-1 break-words">{actionError}</span>
									{askAiFailed && (
										<Button
											type="button"
											size="sm"
											variant="destructive"
											disabled={Boolean(busyAction)}
											onClick={() => void handleAskAiWithImages()}
											className="h-7 shrink-0 px-2.5 text-xs"
										>
											<RotateCcwIcon className="mr-1 size-3" />
											重试
										</Button>
									)}
								</div>
							)}
						</section>

						{reviewMode === "exams" && (
							<section className="rounded-xl border border-border/70 bg-card p-5 shadow-sm">
								<div className="flex items-center justify-between gap-2">
									<div>
										<h3 className="text-sm font-semibold">核对识别到的考试</h3>
										<p className="text-xs text-muted-foreground">
											可直接修改考试名称、日期、时间与关联课程后导入
										</p>
									</div>
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={Boolean(busyAction)}
										onClick={() =>
											setExamRows((prev) => [
												...prev,
												{
													key: `exam-${Date.now()}-${prev.length}`,
													checked: true,
													title: "",
													date: formatLocalDate(),
													time: "",
													location: "",
													notes: "",
													courseId: null,
												},
											])
										}
									>
										<PlusIcon className="mr-1 size-3.5" />
										添加一行
									</Button>
								</div>

								<div className="mt-3 space-y-3">
									{examRows.map((row, idx) => (
										<div
											key={row.key}
											className="rounded-lg border border-border/60 bg-background/60 p-3 space-y-2"
										>
											<div className="flex items-center gap-2">
												<input
													type="checkbox"
													checked={row.checked}
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, checked: e.target.checked } : item,
															),
														)
													}
													className="size-4 accent-primary"
													aria-label={`选择考试 ${row.title || idx + 1}`}
												/>
												<Input
													value={row.title}
													placeholder="考试名称（必填）"
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, title: e.target.value } : item,
															),
														)
													}
													className="h-8 flex-1 text-sm"
												/>
												<button
													type="button"
													aria-label="删除此行"
													onClick={() =>
														setExamRows((prev) => prev.filter((_, i) => i !== idx))
													}
													className="rounded p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
												>
													<Trash2Icon className="size-4" />
												</button>
											</div>

											<div className="grid grid-cols-2 gap-2">
												<Input
													type="date"
													value={row.date}
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, date: e.target.value } : item,
															),
														)
													}
													className="h-8 text-xs"
												/>
												<Input
													value={row.time ?? ""}
													placeholder="时间，如 09:00-11:00"
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, time: e.target.value } : item,
															),
														)
													}
													className="h-8 text-xs"
												/>
											</div>

											<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
												<Input
													value={row.location ?? ""}
													placeholder="考场/地点（可选）"
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, location: e.target.value } : item,
															),
														)
													}
													className="h-8 text-xs"
												/>
												<select
													value={row.courseId ?? ""}
													onChange={(e) =>
														setExamRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, courseId: e.target.value || null } : item,
															),
														)
													}
													className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
												>
													<option value="">不关联课程</option>
													{courses.map((course) => (
														<option key={course.id} value={course.id}>
															{course.name}
														</option>
													))}
												</select>
											</div>

											<Input
												value={row.notes ?? ""}
												placeholder="备注/范围（可选）"
												onChange={(e) =>
													setExamRows((prev) =>
														prev.map((item, i) =>
															i === idx ? { ...item, notes: e.target.value } : item,
														),
													)
												}
												className="h-8 text-xs"
											/>
										</div>
									))}
								</div>

								<div className="mt-4 flex justify-end gap-2">
									<Button
										type="button"
										variant="ghost"
										disabled={Boolean(busyAction)}
										onClick={() => setReviewMode("none")}
									>
										收起
									</Button>
									<Button
										type="button"
										disabled={Boolean(busyAction)}
										onClick={() => void handleConfirmExams()}
									>
										{busyAction === "confirm-exams" ? (
											<Loader2Icon className="mr-1.5 size-4 animate-spin" />
										) : (
											<CheckIcon className="mr-1.5 size-4" />
										)}
										确认导入考试
									</Button>
								</div>
							</section>
						)}

						{reviewMode === "courses" && (
							<section className="rounded-xl border border-border/70 bg-card p-5 shadow-sm">
								<div className="flex items-center justify-between gap-2">
									<div>
										<h3 className="text-sm font-semibold">核对识别到的课程</h3>
										<p className="text-xs text-muted-foreground">
											可直接修改课程名称与备注后批量导入资料库
										</p>
									</div>
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={Boolean(busyAction)}
										onClick={() =>
											setCourseRows((prev) => [
												...prev,
												{
													key: `course-${Date.now()}-${prev.length}`,
													checked: true,
													name: "",
													description: "",
												},
											])
										}
									>
										<PlusIcon className="mr-1 size-3.5" />
										添加一门
									</Button>
								</div>

								<div className="mt-3 space-y-2.5">
									{courseRows.map((row, idx) => (
										<div
											key={row.key}
											className="rounded-lg border border-border/60 bg-background/60 p-3 space-y-2"
										>
											<div className="flex items-center gap-2">
												<input
													type="checkbox"
													checked={row.checked}
													onChange={(e) =>
														setCourseRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, checked: e.target.checked } : item,
															),
														)
													}
													className="size-4 accent-primary"
													aria-label={`选择课程 ${row.name || idx + 1}`}
												/>
												<Input
													value={row.name}
													placeholder="课程名称（必填）"
													onChange={(e) =>
														setCourseRows((prev) =>
															prev.map((item, i) =>
																i === idx ? { ...item, name: e.target.value } : item,
															),
														)
													}
													className="h-8 flex-1 text-sm"
												/>
												<button
													type="button"
													aria-label="删除此行"
													onClick={() =>
														setCourseRows((prev) => prev.filter((_, i) => i !== idx))
													}
													className="rounded p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
												>
													<Trash2Icon className="size-4" />
												</button>
											</div>
											<Input
												value={row.description ?? ""}
												placeholder="课程备注（任课教师、学分或时间，可选）"
												onChange={(e) =>
													setCourseRows((prev) =>
														prev.map((item, i) =>
															i === idx ? { ...item, description: e.target.value } : item,
														),
													)
												}
												className="h-8 text-xs"
											/>
										</div>
									))}
								</div>

								<div className="mt-4 flex justify-end gap-2">
									<Button
										type="button"
										variant="ghost"
										disabled={Boolean(busyAction)}
										onClick={() => setReviewMode("none")}
									>
										收起
									</Button>
									<Button
										type="button"
										disabled={Boolean(busyAction)}
										onClick={() => void handleConfirmCourses()}
									>
										{busyAction === "confirm-courses" ? (
											<Loader2Icon className="mr-1.5 size-4 animate-spin" />
										) : (
											<CheckIcon className="mr-1.5 size-4" />
										)}
										确认导入课程
									</Button>
								</div>
							</section>
						)}
					</>
				)}
			</main>
		</div>
	);
}
