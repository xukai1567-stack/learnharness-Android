"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ImageIcon, Loader2Icon, PlusIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react";
import type { ExtractedCourseDraft } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface VisionModelOption {
	provider: string;
	id: string;
	name: string;
}

interface ReviewRow extends ExtractedCourseDraft {
	key: string;
	checked: boolean;
	exists: boolean;
}

interface CourseImportModalProps {
	open: boolean;
	existingCourseNames: string[];
	onClose: () => void;
	onImported: (summary: { createdCount: number; skippedCount: number }) => void;
}

export function CourseImportModal({
	open,
	existingCourseNames,
	onClose,
	onImported,
}: CourseImportModalProps) {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [files, setFiles] = useState<Array<{ file: File; previewUrl: string }>>([]);
	const [visionModels, setVisionModels] = useState<VisionModelOption[]>([]);
	const [selectedModel, setSelectedModel] = useState<string>("");
	const [step, setStep] = useState<"select" | "review">("select");
	const [rows, setRows] = useState<ReviewRow[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const existingSet = useMemo(
		() => new Set(existingCourseNames.map((n) => n.trim().toLowerCase())),
		[existingCourseNames],
	);

	useEffect(() => {
		if (!open) return;
		setError(null);
		let cancelled = false;
		void fetch("/api/library/courses/extract-from-image", { cache: "no-store" })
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
			setError("请至少选择一张课程表或课程列表截图。");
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
			const res = await fetch("/api/library/courses/extract-from-image", {
				method: "POST",
				body: form,
			});
			const data = (await res.json()) as { courses?: ExtractedCourseDraft[]; error?: string };
			if (!res.ok) throw new Error(data.error || "识图提取失败");
			const extracted = Array.isArray(data.courses) ? data.courses : [];
			if (extracted.length === 0) {
				throw new Error("未能从图片中识别出课程名称，请尝试更清晰的截图或手动补充。");
			}
			setRows(
				extracted.map((c, idx) => {
					const exists = existingSet.has(c.name.trim().toLowerCase());
					return {
						key: `${idx}-${Date.now()}`,
						name: c.name,
						description: c.description ?? "",
						checked: !exists,
						exists,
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
			.filter((r) => r.checked && r.name.trim())
			.map((r) => ({
				name: r.name.trim(),
				...(r.description?.trim() ? { description: r.description.trim() } : {}),
			}));
		if (selectedDrafts.length === 0) {
			setError("请至少勾选一门要导入的课程。");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/library/courses", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ courses: selectedDrafts }),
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

	const selectedCount = rows.filter((r) => r.checked && r.name.trim()).length;

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
			onClick={() => { if (!busy) onClose(); }}
		>
			<div
				className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<SparklesIcon className="size-4 text-primary" />
						<h2 className="text-sm font-semibold">识图批量导入课程</h2>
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
					上传课程表、选课清单或教学大纲截图（最多 5 张），自动识别课程名称并去重导入。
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
								{files.length === 0 ? "选择课程表 / 课程清单图片（1–5 张）" : `继续添加图片（${files.length}/5）`}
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
								共识别出 {rows.length} 门课程，可勾选或编辑名称后批量导入：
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
										{ key: `manual-${Date.now()}`, name: "", description: "", checked: true, exists: false },
									])
								}
								className="h-7 px-2 text-[11px]"
							>
								<PlusIcon className="mr-1 size-3" /> 手动补充
								</Button>
							</div>
						</div>

						<div className="max-h-64 space-y-2 overflow-y-auto pr-1">
							{rows.map((row, idx) => (
								<div key={row.key} className="flex items-start gap-2 rounded-md border border-border bg-card p-2">
									<input
										type="checkbox"
										checked={row.checked}
										onChange={(e) => {
											const checked = e.target.checked;
											setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, checked } : r)));
										}}
										className="mt-2 size-3.5 shrink-0"
									/>
									<div className="min-w-0 flex-1 space-y-1">
										<div className="flex items-center gap-1.5">
											<Input
												value={row.name}
												onChange={(e) => {
													const name = e.target.value;
													const exists = existingSet.has(name.trim().toLowerCase());
													setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, name, exists } : r)));
												}}
												placeholder="课程名称"
												className="h-7 text-xs"
											/>
											{row.exists && (
												<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
													已存在
												</span>
											)}
										</div>
										<Input
											value={row.description ?? ""}
											onChange={(e) => {
												const description = e.target.value;
												setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, description } : r)));
											}}
											placeholder="备注（可选，如教师/学分）"
											className="h-7 text-[11px] text-muted-foreground"
										/>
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
										`批量导入（${selectedCount} 门）`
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
