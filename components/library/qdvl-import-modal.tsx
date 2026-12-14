"use client";

import { useEffect, useRef, useState } from "react";
import {
	AlertTriangleIcon,
	CheckCircle2Icon,
	FileTextIcon,
	Loader2Icon,
	RefreshCwIcon,
	UploadIcon,
	XIcon,
} from "lucide-react";
import type { QdvlImportAnomalyKind, QdvlImportPreview } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export interface QdvlImportModalProps {
	open: boolean;
	courseId: string;
	courseName?: string;
	onClose: () => void;
	onImported: () => void;
}

const ANOMALY_LABELS: Record<QdvlImportAnomalyKind, string> = {
	missing_number: "缺号",
	duplicate_number: "重复题号",
	few_options: "选项不足",
	out_of_range_key: "答案越界",
	multiple_answers: "多选/多答案",
	conflict_key: "答案冲突",
	missing_key: "缺少答案",
	unparsed_block: "无法切分",
	count_mismatch: "题数不一致",
};

export function QdvlImportModal({
	open,
	courseId,
	courseName,
	onClose,
	onImported,
}: QdvlImportModalProps) {
	const questionFileRef = useRef<HTMLInputElement>(null);
	const schoolFileRef = useRef<HTMLInputElement>(null);
	const reviewFileRef = useRef<HTMLInputElement>(null);

	const [questionMarkdown, setQuestionMarkdown] = useState("");
	const [schoolAnswerMarkdown, setSchoolAnswerMarkdown] = useState("");
	const [reviewAnswerMarkdown, setReviewAnswerMarkdown] = useState("");
	const [declaredCountRaw, setDeclaredCountRaw] = useState("");

	const [preview, setPreview] = useState<QdvlImportPreview | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const busy = previewing || confirming;

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !busy) {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, busy, onClose]);

	useEffect(() => {
		if (!open) {
			setError(null);
		}
	}, [open]);

	if (!open) return null;

	const parseDeclaredCount = (): number | undefined => {
		const trimmed = declaredCountRaw.trim();
		if (!trimmed) return undefined;
		const n = Number(trimmed);
		if (!Number.isFinite(n) || n <= 0) return undefined;
		return Math.floor(n);
	};

	const handleReadFile = async (
		file: File | undefined,
		setter: (value: string) => void,
	) => {
		if (!file) return;
		try {
			const text = await file.text();
			setter(text);
			setPreview(null);
			setError(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : "读取文件失败");
		}
	};

	const handlePreview = async () => {
		if (!questionMarkdown.trim()) {
			setError("请先粘贴或上传题库 Markdown 内容。");
			return;
		}
		setPreviewing(true);
		setError(null);
		try {
			const res = await fetch("/api/qdvl/import/preview", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					questionMarkdown,
					schoolAnswerMarkdown: schoolAnswerMarkdown.trim() ? schoolAnswerMarkdown : undefined,
					reviewAnswerMarkdown: reviewAnswerMarkdown.trim() ? reviewAnswerMarkdown : undefined,
					declaredCount: parseDeclaredCount(),
				}),
			});
			const data = (await res.json().catch(() => null)) as
				| { preview?: QdvlImportPreview; error?: string }
				| QdvlImportPreview
				| null;
			if (!res.ok) {
				throw new Error(
					(data && "error" in data && data.error) || `预览失败 (HTTP ${res.status})`,
				);
			}
			const nextPreview =
				data && "preview" in data && data.preview
					? data.preview
					: (data as QdvlImportPreview | null);
			if (!nextPreview || !nextPreview.counts) {
				throw new Error("预览响应格式异常");
			}
			setPreview(nextPreview);
		} catch (err) {
			setError(err instanceof Error ? err.message : "预览清点失败");
		} finally {
			setPreviewing(false);
		}
	};

	const handleConfirm = async () => {
		if (!preview) return;
		if (!courseId) {
			setError("请先选择一个课程后再导入题库。");
			return;
		}
		setConfirming(true);
		setError(null);
		try {
			const res = await fetch("/api/qdvl/import/confirm", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courseId,
					questionMarkdown,
					schoolAnswerMarkdown: schoolAnswerMarkdown.trim() ? schoolAnswerMarkdown : undefined,
					reviewAnswerMarkdown: reviewAnswerMarkdown.trim() ? reviewAnswerMarkdown : undefined,
					declaredCount: parseDeclaredCount(),
					preview,
				}),
			});
			const data = (await res.json().catch(() => null)) as { error?: string } | null;
			if (!res.ok) {
				throw new Error(data?.error || `导入失败 (HTTP ${res.status})`);
			}
			onImported();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "确认导入失败");
		} finally {
			setConfirming(false);
		}
	};

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label="导入题库 Markdown"
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-6 backdrop-blur-xs"
			onClick={(e) => {
				if (e.target === e.currentTarget && !busy) onClose();
			}}
		>
			<div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-xl">
				{/* Header */}
				<div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
					<div className="min-w-0">
						<h2 className="flex items-center gap-2 text-sm font-semibold">
							<FileTextIcon className="size-4 shrink-0 text-primary" />
							<span>导入题库（按题看图学）</span>
						</h2>
						{courseName && (
							<p className="mt-0.5 truncate text-[11px] text-muted-foreground">
								目标课程：<span data-lhzh-skip="">{courseName}</span>
							</p>
						)}
					</div>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={busy}
						onClick={onClose}
						className="h-8 w-8 p-0"
						aria-label="关闭导入弹窗"
					>
						<XIcon className="size-4" />
					</Button>
				</div>

				{/* Body */}
				<div className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
					{error && (
						<div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
							<AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
							<span>{error}</span>
						</div>
					)}

					{/* Step 1 Inputs */}
					<div className="space-y-3">
						{/* Question bank markdown */}
						<div className="space-y-1.5">
							<div className="flex items-center justify-between gap-2">
								<label
									htmlFor="qdvl-question-md"
									className="text-xs font-medium text-foreground"
								>
									题库 Markdown <span className="text-destructive">*</span>
								</label>
								<div>
									<input
										ref={questionFileRef}
										type="file"
										accept=".md,.markdown,.txt,text/markdown,text/plain"
										className="hidden"
										onChange={(e) => {
											void handleReadFile(e.target.files?.[0], setQuestionMarkdown);
											e.target.value = "";
										}}
									/>
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() => questionFileRef.current?.click()}
										className="h-7 px-2 text-[11px]"
									>
										<UploadIcon className="mr-1 size-3" /> 上传 .md 文件
									</Button>
								</div>
							</div>
							<Textarea
								id="qdvl-question-md"
								data-lhzh-skip=""
								rows={6}
								disabled={busy}
								value={questionMarkdown}
								onChange={(e) => {
									setQuestionMarkdown(e.target.value);
									setPreview(null);
								}}
								placeholder="粘贴题库 Markdown（支持单选题 A-E、判断题 True/False、分节标题等）…"
								className="font-mono text-xs"
							/>
						</div>

						{/* Optional school key & personal review */}
						<div className="grid gap-3 sm:grid-cols-2">
							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<label
										htmlFor="qdvl-school-md"
										className="text-xs font-medium text-foreground"
									>
										学校参考答案 Markdown（可选）
									</label>
									<div>
										<input
											ref={schoolFileRef}
											type="file"
											accept=".md,.markdown,.txt,text/markdown,text/plain"
											className="hidden"
											onChange={(e) => {
												void handleReadFile(e.target.files?.[0], setSchoolAnswerMarkdown);
												e.target.value = "";
											}}
										/>
										<Button
											type="button"
											size="sm"
											variant="outline"
											disabled={busy}
											onClick={() => schoolFileRef.current?.click()}
											className="h-7 px-2 text-[11px]"
										>
											<UploadIcon className="mr-1 size-3" /> 上传
										</Button>
									</div>
								</div>
								<Textarea
									id="qdvl-school-md"
									data-lhzh-skip=""
									rows={4}
									disabled={busy}
									value={schoolAnswerMarkdown}
									onChange={(e) => {
										setSchoolAnswerMarkdown(e.target.value);
										setPreview(null);
									}}
									placeholder="如：1. A  2. C  3. True…"
									className="font-mono text-xs"
								/>
							</div>

							<div className="space-y-1.5">
								<div className="flex items-center justify-between gap-2">
									<label
										htmlFor="qdvl-review-md"
										className="text-xs font-medium text-foreground"
									>
										个人复核说明 Markdown（可选）
									</label>
									<div>
										<input
											ref={reviewFileRef}
											type="file"
											accept=".md,.markdown,.txt,text/markdown,text/plain"
											className="hidden"
											onChange={(e) => {
												void handleReadFile(e.target.files?.[0], setReviewAnswerMarkdown);
												e.target.value = "";
											}}
										/>
										<Button
											type="button"
											size="sm"
											variant="outline"
											disabled={busy}
											onClick={() => reviewFileRef.current?.click()}
											className="h-7 px-2 text-[11px]"
										>
											<UploadIcon className="mr-1 size-3" /> 上传
										</Button>
									</div>
								</div>
								<Textarea
									id="qdvl-review-md"
									data-lhzh-skip=""
									rows={4}
									disabled={busy}
									value={reviewAnswerMarkdown}
									onChange={(e) => {
										setReviewAnswerMarkdown(e.target.value);
										setPreview(null);
									}}
									placeholder="与学校答案不一致时将标记为「待复核」，不会静默覆盖…"
									className="font-mono text-xs"
								/>
							</div>
						</div>

						{/* Declared total count */}
						<div className="flex flex-wrap items-center gap-3">
							<label
								htmlFor="qdvl-declared-count"
								className="text-xs font-medium text-foreground"
							>
								声明总题数（可选，用于核对漏题）
							</label>
							<Input
								id="qdvl-declared-count"
								type="number"
								min={1}
								step={1}
								disabled={busy}
								value={declaredCountRaw}
								onChange={(e) => {
									setDeclaredCountRaw(e.target.value);
									setPreview(null);
								}}
								placeholder="例如 202"
								className="h-8 w-28 text-xs"
							/>
						</div>
					</div>

					{/* Preview Report */}
					{preview && (
						<div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-1.5 text-xs font-semibold">
									<CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />
									<span>清点结果（共识别 {preview.counts.total} 题）</span>
								</div>
								<span className="font-mono text-[10px] text-muted-foreground">
									hash: {preview.importHash.slice(0, 10)}
								</span>
							</div>

							{/* 4 mutually exclusive count badges */}
							<div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
								<div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2">
									<div className="text-[11px] text-emerald-700 dark:text-emerald-300">可评分</div>
									<div className="mt-0.5 text-base font-semibold tabular-nums text-emerald-800 dark:text-emerald-200">
										{preview.counts.gradable}
									</div>
								</div>
								<div className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-2">
									<div className="text-[11px] text-sky-700 dark:text-sky-300">仅练习</div>
									<div className="mt-0.5 text-base font-semibold tabular-nums text-sky-800 dark:text-sky-200">
										{preview.counts.practiceOnly}
									</div>
								</div>
								<div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2">
									<div className="text-[11px] text-amber-700 dark:text-amber-300">待复核</div>
									<div className="mt-0.5 text-base font-semibold tabular-nums text-amber-800 dark:text-amber-200">
										{preview.counts.needsReview}
									</div>
								</div>
								<div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-2">
									<div className="text-[11px] text-rose-700 dark:text-rose-300">无法切分</div>
									<div className="mt-0.5 text-base font-semibold tabular-nums text-rose-800 dark:text-rose-200">
										{preview.counts.unparsed}
									</div>
								</div>
							</div>

							{/* Anomaly list */}
							{preview.anomalies.length > 0 ? (
								<div className="space-y-1.5">
									<div className="text-xs font-medium text-amber-700 dark:text-amber-300">
										发现 {preview.anomalies.length} 项异常提示（可修改后重新清点，或直接导入后逐题复核）：
									</div>
									<div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-border bg-background p-2">
										{preview.anomalies.map((item, idx) => (
											<div
												key={`${item.kind}-${item.originalNo ?? ""}-${item.lineStart ?? idx}-${idx}`}
												className="flex flex-wrap items-start gap-1.5 border-b border-border/50 pb-1 text-[11px] last:border-b-0 last:pb-0"
											>
												<span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-200">
													{ANOMALY_LABELS[item.kind] ?? item.kind}
												</span>
												{item.originalNo && (
													<span className="shrink-0 font-mono text-muted-foreground">
														#{item.originalNo}
													</span>
												)}
												{item.lineStart !== undefined && (
													<span className="shrink-0 font-mono text-muted-foreground">
														L{item.lineStart}
													</span>
												)}
												<span data-lhzh-skip="" className="min-w-0 flex-1 text-foreground/90">
													{item.message}
												</span>
											</div>
										))}
									</div>
								</div>
							) : (
								<p className="text-[11px] text-emerald-700 dark:text-emerald-300">
									未发现缺号、重复、越界或答案冲突，可直接确认导入。
								</p>
							)}
						</div>
					)}
				</div>

				{/* Footer */}
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3">
					<p className="text-[11px] text-muted-foreground">
						导入后原题英文与公式将受保护，不会被界面翻译插件改写。
					</p>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={onClose}
							className="h-8 text-xs"
						>
							取消
						</Button>
						<Button
							type="button"
							size="sm"
							variant={preview ? "secondary" : "default"}
							disabled={busy || !questionMarkdown.trim()}
							onClick={() => void handlePreview()}
							className="h-8 text-xs"
						>
							{previewing ? (
								<Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
							) : preview ? (
								<RefreshCwIcon className="mr-1.5 size-3.5" />
							) : null}
							{preview ? "重新预览清点" : "预览清点"}
						</Button>
						{preview && (
							<Button
								type="button"
								size="sm"
								disabled={busy || preview.counts.total === 0}
								onClick={() => void handleConfirm()}
								className="h-8 text-xs"
							>
								{confirming && <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />}
								确认导入 ({preview.counts.total} 题)
							</Button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
