"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ImageIcon, Loader2Icon, PlusIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react";
import { examDedupKey, formatExamTimeRange, splitExamTimeRange, type ExamRecord, type ExtractedExamDraft, type LibraryCourse } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface VisionModelOption {
	provider: string;
	id: string;
	name: string;
}

interface ReviewRow extends ExtractedExamDraft {
	key: string;
	checked: boolean;
	exists: boolean;
	possibleDuplicate: boolean;
	reminderDays: number;
}

function isPossibleDuplicate(
	row: { title: string; date: string; time?: string; location?: string },
	rowIndex: number,
	allRows: ReadonlyArray<{ title: string; date: string; time?: string; location?: string }>,
	existingExams: ReadonlyArray<ExamRecord>,
	exists: boolean,
): boolean {
	if (exists || !row.date || !row.title.trim()) return false;
	const normTitle = row.title.replace(/\s+/g, " ").trim().toLowerCase();
	const normLoc = (row.location ?? "").trim().toLowerCase();
	const hasTime = Boolean(row.time?.trim());

	const matchesCandidate = (other: { title: string; date: string; time?: string; location?: string }) => {
		if (other.date !== row.date) return false;
		if (other.title.replace(/\s+/g, " ").trim().toLowerCase() !== normTitle) return false;
		const otherHasTime = Boolean(other.time?.trim());
		const otherLoc = (other.location ?? "").trim().toLowerCase();
		return !hasTime || !otherHasTime || normLoc !== otherLoc;
	};

	if (existingExams.some(matchesCandidate)) return true;
	return allRows.some((other, i) => i !== rowIndex && matchesCandidate(other));
}

interface ExamImportModalProps {
	open: boolean;
	courses: LibraryCourse[];
	existingExams: ExamRecord[];
	onClose: () => void;
	onImported: (summary: { createdCount: number; skippedCount: number }) => void;
}

export function ExamImportModal({
	open,
	courses,
	existingExams,
	onClose,
	onImported,
}: ExamImportModalProps) {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [files, setFiles] = useState<Array<{ file: File; previewUrl: string }>>([]);
	const [visionModels, setVisionModels] = useState<VisionModelOption[]>([]);
	const [selectedModel, setSelectedModel] = useState<string>("");
	const [step, setStep] = useState<"select" | "review">("select");
	const [rows, setRows] = useState<ReviewRow[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const existingSet = useMemo(
		() => new Set(existingExams.map((e) => examDedupKey(e.title, e.date, e.time))),
		[existingExams],
	);

	useEffect(() => {
		if (!open) return;
		setError(null);
		let cancelled = false;
		void fetch("/api/exams/extract-from-image", { cache: "no-store" })
			.then((r) => (r.ok ? r.json() : null))
			.then((data: { visionModels?: VisionModelOption[]; defaultModel?: VisionModelOption | null } | null) => {
				if (cancelled || !data) return;
				const list = Array.isArray(data.visionModels) ? data.visionModels : [];
				setVisionModels(list);
				if (data.defaultModel) {
					setSelectedModel(`${data.defaultModel.provider}::${data.defaultModel.id}`);
				} else if (list[0]) {
					setSelectedModel(`${list[0].provider}::${list[0].id}`);
				} else {
					setSelectedModel("");
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !busy) onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, busy, onClose]);

	useEffect(() => {
		if (!open) {
			setFiles((prev) => {
				for (const item of prev) URL.revokeObjectURL(item.previewUrl);
				return [];
			});
			setStep("select");
			setRows([]);
			setError(null);
		}
	}, [open]);

	if (!open) return null;

	const handlePickFiles = (fileList: FileList | null) => {
		if (!fileList) return;
		setError(null);
		const next: Array<{ file: File; previewUrl: string }> = [];
		for (const f of Array.from(fileList)) {
			if (files.length + next.length >= 5) break;
			next.push({ file: f, previewUrl: URL.createObjectURL(f) });
		}
		setFiles((prev) => [...prev, ...next]);
	};

	const removeFile = (idx: number) => {
		setFiles((prev) => {
			const target = prev[idx];
			if (target) URL.revokeObjectURL(target.previewUrl);
			return prev.filter((_, i) => i !== idx);
		});
	};

	const handleExtract = async () => {
		if (files.length === 0) {
			setError("请至少选择一张考试安排表截图。");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const form = new FormData();
			for (const item of files) form.append("images", item.file);
			if (selectedModel.includes("::")) {
				const sep = selectedModel.indexOf("::");
				form.append("provider", selectedModel.slice(0, sep));
				form.append("modelId", selectedModel.slice(sep + 2));
			}
			const res = await fetch("/api/exams/extract-from-image", {
				method: "POST",
				body: form,
			});
			const data = (await res.json()) as { exams?: ExtractedExamDraft[]; error?: string };
			if (!res.ok) throw new Error(data.error || "识图提取失败");
			const extracted = Array.isArray(data.exams) ? data.exams : [];
			if (extracted.length === 0) {
				throw new Error("未能从图片中识别出考试安排，请尝试更清晰的截图或手动添加。");
			}
			const sorted = [...extracted].sort((a, b) => {
				if (!a.date && b.date) return 1;
				if (a.date && !b.date) return -1;
				const dCmp = a.date.localeCompare(b.date);
				if (dCmp !== 0) return dCmp;
				return (a.time ?? "").localeCompare(b.time ?? "");
			});
			setRows(
				sorted.map((ex, idx) => {
					const exists = Boolean(ex.date && existingSet.has(examDedupKey(ex.title, ex.date, ex.time)));
					const possibleDuplicate = isPossibleDuplicate(ex, idx, sorted, existingExams, exists);
					return {
						key: `${idx}-${Date.now()}`,
						title: ex.title,
						date: ex.date,
						time: ex.time ?? "",
						location: ex.location ?? "",
						notes: ex.notes ?? "",
						courseId: ex.courseId ?? null,
						courseName: ex.courseName,
						reminderDays: 3,
						checked: !exists,
						exists,
						possibleDuplicate,
					};
				}),
			);
			setStep("review");
		} catch (e) {
			setError(e instanceof Error ? e.message : "识图提取失败");
		} finally {
			setBusy(false);
		}
	};

	const handleBatchImport = async () => {
		const selectedDrafts = rows
			.filter((r) => r.checked && r.title.trim())
			.map((r) => ({
				title: r.title.trim(),
				date: r.date.trim(),
				...(r.time?.trim() ? { time: r.time.trim() } : {}),
				...(r.courseId ? { courseId: r.courseId } : {}),
				...(r.location?.trim() ? { location: r.location.trim() } : {}),
				...(r.notes?.trim() ? { notes: r.notes.trim() } : {}),
				reminderDays: r.reminderDays,
			}));

		if (selectedDrafts.length === 0) {
			setError("请至少勾选一场要导入的考试。");
			return;
		}
		if (selectedDrafts.some((d) => !d.date)) {
			setError("请为所有勾选的考试填写有效日期（YYYY-MM-DD）。");
			return;
		}
		for (const d of selectedDrafts) {
			const { start, end } = splitExamTimeRange(d.time);
			if (start && end && end <= start) {
				setError(`「${d.title}」的结束时间必须晚于开始时间。`);
				return;
			}
		}

		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/exams", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ exams: selectedDrafts }),
			});
			const data = (await res.json()) as { created?: unknown[]; skipped?: unknown[]; error?: string };
			if (!res.ok) throw new Error(data.error || "批量导入失败");
			onImported({
				createdCount: Array.isArray(data.created) ? data.created.length : 0,
				skippedCount: Array.isArray(data.skipped) ? data.skipped.length : 0,
			});
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : "批量导入失败");
		} finally {
			setBusy(false);
		}
	};

	const selectedCount = rows.filter((r) => r.checked && r.title.trim()).length;

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
			onClick={() => { if (!busy) onClose(); }}
		>
			<div
				className="max-h-[90dvh] w-full max-w-xl overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<SparklesIcon className="size-4 text-primary" />
						<h2 className="text-sm font-semibold">识图批量导入考试</h2>
					</div>
					<button
						type="button"
						disabled={busy}
						onClick={onClose}
						aria-label="关闭"
						className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-50"
					>
						<XIcon className="size-4" />
					</button>
				</div>

				<p className="mt-1 text-xs text-muted-foreground">
					上传考试安排表或教务通知截图（最多 5 张），自动提取考试名称、日期、时间、考场并匹配已有课程。
				</p>

				{error && (
					<div className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
						{error}
					</div>
				)}

				{step === "select" ? (
					<div className="mt-4 space-y-3 text-xs">
						<div className="space-y-1">
							<label className="block text-[11px] text-muted-foreground">识图模型</label>
							<select
								value={selectedModel}
								onChange={(e) => setSelectedModel(e.target.value)}
								disabled={busy || visionModels.length === 0}
								className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
							>
								{visionModels.length === 0 ? (
									<option value="">未检测到支持识图的已配置模型</option>
								) : (
									visionModels.map((m) => (
										<option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
											{m.name} ({m.provider})
										</option>
									))
								)}
							</select>
						</div>

						<div>
							<input
								ref={fileInputRef}
								type="file"
								accept="image/*"
								multiple
								className="hidden"
								onChange={(e) => {
									handlePickFiles(e.target.files);
									e.target.value = "";
								}}
							/>
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={busy || files.length >= 5}
								onClick={() => fileInputRef.current?.click()}
								className="w-full border-dashed"
							>
								<ImageIcon className="mr-1.5 size-3.5" />
								{files.length === 0 ? "选择考试安排截图（1–5 张）" : `继续添加图片（${files.length}/5）`}
							</Button>
						</div>

						{files.length > 0 && (
							<div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
								{files.map((item, idx) => (
									<div key={item.previewUrl} className="group relative aspect-square overflow-hidden rounded-md border border-border bg-muted">
										{/* eslint-disable-next-line @next/next/no-img-element */}
										<img src={item.previewUrl} alt={item.file.name} className="h-full w-full object-cover" />
										<button
											type="button"
											disabled={busy}
											onClick={() => removeFile(idx)}
											aria-label="移除图片"
											className="absolute right-1 top-1 rounded-full bg-black/70 p-0.5 text-white hover:bg-black"
										>
											<XIcon className="size-3" />
										</button>
									</div>
								))}
							</div>
						)}

						<div className="flex justify-end gap-2 pt-2">
							<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
								取消
							</Button>
							<Button
								type="button"
								size="sm"
								disabled={busy || files.length === 0 || visionModels.length === 0}
								onClick={() => void handleExtract()}
							>
								{busy ? (
									<>
										<Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> 正在识图提取…
									</>
								) : (
									"开始识图提取"
								)}
							</Button>
						</div>
					</div>
				) : (
					<div className="mt-4 space-y-3 text-xs">
						<div className="flex items-center justify-between gap-2">
							<span className="text-[11px] text-muted-foreground">
								共识别出 {rows.length} 场考试，可核对并编辑后批量导入：
							</span>
							<div className="flex items-center gap-1">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busy || rows.length === 0}
									onClick={() => {
										const allChecked = rows.every((r) => r.checked);
										setRows((prev) => prev.map((r) => ({ ...r, checked: !allChecked })));
									}}
									className="h-7 px-2 text-[11px]"
								>
									{rows.every((r) => r.checked) ? "取消全选" : "全选"}
								</Button>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={busy}
								onClick={() =>
									setRows((prev) => [
										...prev,
										{
											key: `manual-${Date.now()}`,
											title: "",
											date: "",
											time: "",
											location: "",
											notes: "",
											courseId: null,
											reminderDays: 3,
											checked: true,
											exists: false,
											possibleDuplicate: false,
										},
									])
								}
								className="h-7 px-2 text-[11px]"
							>
								<PlusIcon className="mr-1 size-3" /> 手动补充
								</Button>
							</div>
						</div>

						<div className="max-h-72 space-y-2 overflow-y-auto pr-1">
							{rows.map((row, idx) => (
								<div key={row.key} className="flex items-start gap-2 rounded-md border border-border bg-card p-2.5">
									<input
										type="checkbox"
										checked={row.checked}
										onChange={(e) => {
											const checked = e.target.checked;
											setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, checked } : r)));
										}}
										className="mt-2 size-3.5 shrink-0"
									/>
									<div className="min-w-0 flex-1 space-y-1.5">
										<div className="flex items-center gap-1.5">
											<Input
												value={row.title}
												onChange={(e) => {
													const title = e.target.value;
													setRows((prev) =>
														prev.map((r, i) => {
															if (i !== idx) return r;
															const next = { ...r, title };
															const exists = Boolean(next.date && existingSet.has(examDedupKey(next.title, next.date, next.time)));
															const possibleDuplicate = isPossibleDuplicate(next, i, prev, existingExams, exists);
															return { ...next, exists, possibleDuplicate };
														}),
													);
												}}
												placeholder="考试名称 *"
												className="h-7 text-xs"
											/>
											{row.exists && (
												<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
													已存在
												</span>
											)}
											{!row.exists && row.possibleDuplicate && (
												<span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
													疑似重复
												</span>
											)}
										</div>
										<div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
											<Input
												type="date"
												value={row.date}
												onChange={(e) => {
													const date = e.target.value;
													setRows((prev) =>
														prev.map((r, i) => {
															if (i !== idx) return r;
															const next = { ...r, date };
															const exists = Boolean(next.date && existingSet.has(examDedupKey(next.title, next.date, next.time)));
															const possibleDuplicate = isPossibleDuplicate(next, i, prev, existingExams, exists);
															return { ...next, exists, possibleDuplicate };
														}),
													);
												}}
												className="h-7 text-[11px]"
											/>
											<div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1">
												<Input
													type="time"
													value={splitExamTimeRange(row.time).start}
													onChange={(e) => {
														const next = formatExamTimeRange(e.target.value, splitExamTimeRange(row.time).end);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, time: next } : r)));
													}}
													aria-label="开始时间"
													className="h-7 text-[11px]"
												/>
												<span className="text-[11px] text-muted-foreground">–</span>
												<Input
													type="time"
													value={splitExamTimeRange(row.time).end}
													onChange={(e) => {
														const next = formatExamTimeRange(splitExamTimeRange(row.time).start, e.target.value);
														setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, time: next } : r)));
													}}
													aria-label="结束时间"
													className="h-7 text-[11px]"
												/>
											</div>
										</div>
										<div className="grid grid-cols-2 gap-1.5">
											<select
												value={row.courseId ?? ""}
												onChange={(e) => {
													const courseId = e.target.value || null;
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, courseId } : r)));
												}}
												className="h-7 w-full rounded-md border border-input bg-background px-2 text-[11px]"
											>
												<option value="">不关联课程</option>
												{courses.map((c) => (
													<option key={c.id} value={c.id}>{c.name}</option>
												))}
											</select>
											<Input
												value={row.location ?? ""}
												onChange={(e) => {
													const location = e.target.value;
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, location } : r)));
												}}
												placeholder="考场 / 地点"
												className="h-7 text-[11px]"
											/>
										</div>
									</div>
									<button
										type="button"
										disabled={busy}
										onClick={() => setRows((prev) => prev.filter((_, i) => i !== idx))}
										aria-label="删除此行"
										className="mt-1.5 rounded p-1 text-muted-foreground hover:text-destructive"
									>
										<Trash2Icon className="size-3.5" />
									</button>
								</div>
							))}
						</div>

						<div className="flex flex-wrap items-center justify-between gap-2 pt-2">
							<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setStep("select")}>
								重新选图
							</Button>
							<div className="flex items-center gap-2">
								<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
									取消
								</Button>
								<Button
									type="button"
									size="sm"
									disabled={busy || selectedCount === 0}
									onClick={() => void handleBatchImport()}
								>
									{busy ? (
										<>
											<Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> 正在导入…
										</>
									) : (
										`批量导入（${selectedCount} 场）`
									)}
								</Button>
							</div>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
