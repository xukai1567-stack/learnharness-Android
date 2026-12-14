"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
	BookOpenIcon,
	CheckIcon,
	EyeIcon,
	EyeOffIcon,
	ExternalLinkIcon,
	ImageIcon,
	Loader2Icon,
	PinIcon,
	PinOffIcon,
	SlidersHorizontalIcon,
	ZoomInIcon,
} from "lucide-react";
import type { QdvlEvidenceCandidate, QdvlSourceLabel } from "@/src/core";
import { ImageLightbox } from "./image-lightbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface QdvlCourseFigureSummary {
	id: string;
	relPath?: string;
	assetPath?: string;
	pageNo: number | null;
	caption: string;
	imageUrl?: string;
}

export interface QdvlCourseDocumentSummary {
	id: string;
	title: string;
	sha256: string;
	pageCount: number | null;
	figures: QdvlCourseFigureSummary[];
}

export interface QdvlManualPinPayload {
	docId: string;
	docSha256: string;
	docTitle: string;
	locatorKind: "figure" | "page";
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	sourceLabel: QdvlSourceLabel;
}

export interface QdvlTextExcerptItem {
	docId: string;
	docTitle: string;
	pageNo: number;
	chapterTitle: string | null;
	snippet: string;
	sourceLabel: QdvlSourceLabel;
}

export interface QdvlEvidencePanelProps {
	questionId: string | null;
	questionNo?: string;
	candidates: QdvlEvidenceCandidate[];
	textExcerpts?: QdvlTextExcerptItem[];
	courseDocuments: QdvlCourseDocumentSummary[];
	loading?: boolean;
	error?: string | null;
	masked: boolean;
	onToggleMask: () => void;
	onPinCandidate: (candidate: QdvlEvidenceCandidate) => Promise<void>;
	onUnpinCandidate?: (candidate: QdvlEvidenceCandidate) => Promise<void>;
	onManualPin: (payload: QdvlManualPinPayload) => Promise<void>;
	compact?: boolean;
}

function sourceBadgeClass(label: QdvlSourceLabel): string {
	switch (label) {
		case "教材原图":
			return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
		case "教材原页":
			return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300";
		case "课件":
			return "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300";
		case "用户补充":
			return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
		default:
			return "border-border bg-muted text-muted-foreground";
	}
}

function confidenceLabel(confidence: QdvlEvidenceCandidate["confidence"]): string {
	if (confidence === "high") return "高匹配";
	if (confidence === "medium") return "中匹配";
	return "待确认";
}

function resolveFigureImageUrl(docId: string, fig: QdvlCourseFigureSummary): string {
	if (fig.imageUrl) return fig.imageUrl;
	const rel = (fig.relPath || fig.assetPath || "").replace(/^\/+/, "");
	if (rel) {
		const encoded = rel
			.split("/")
			.map((seg) => encodeURIComponent(seg))
			.join("/");
		return `/api/library/documents/${encodeURIComponent(docId)}/assets/${encoded}`;
	}
	if (fig.pageNo && fig.pageNo > 0) {
		return `/api/library/documents/${encodeURIComponent(docId)}/pages/${fig.pageNo}/image`;
	}
	return "";
}

export function QdvlEvidencePanel({
	questionId,
	questionNo,
	candidates,
	textExcerpts: serverTextExcerpts = [],
	courseDocuments,
	loading = false,
	error = null,
	masked,
	onToggleMask,
	onPinCandidate,
	onUnpinCandidate,
	onManualPin,
	compact = false,
}: QdvlEvidencePanelProps) {
	const [activeIndex, setActiveIndex] = useState(0);
	const [lightboxOpen, setLightboxOpen] = useState(false);
	const [pinBusy, setPinBusy] = useState(false);

	// Manual picker state
	const [pickerOpen, setPickerOpen] = useState(false);
	const [selectedDocId, setSelectedDocId] = useState<string>("");
	const [pickerKind, setPickerKind] = useState<"figure" | "page">("figure");
	const [selectedFigureId, setSelectedFigureId] = useState<string>("");
	const [selectedPageNo, setSelectedPageNo] = useState<string>("1");

	useEffect(() => {
		setActiveIndex(0);
		setPickerOpen(false);
	}, [questionId]);

	useEffect(() => {
		if (activeIndex >= candidates.length && candidates.length > 0) {
			setActiveIndex(0);
		}
	}, [candidates.length, activeIndex]);

	useEffect(() => {
		if (!selectedDocId && courseDocuments.length > 0) {
			const first = courseDocuments[0]!;
			setSelectedDocId(first.id);
			if (first.figures.length > 0) {
				setPickerKind("figure");
				setSelectedFigureId(first.figures[0]!.id);
			} else {
				setPickerKind("page");
			}
		}
	}, [courseDocuments, selectedDocId]);

	const activeCandidate = candidates[activeIndex] ?? null;
	const hasReliableFigure = Boolean(
		activeCandidate && activeCandidate.imageUrl && activeCandidate.sourceLabel !== "暂缺",
	);

	const selectedDoc = useMemo(
		() => courseDocuments.find((d) => d.id === selectedDocId) ?? courseDocuments[0] ?? null,
		[courseDocuments, selectedDocId],
	);

	const selectedFigure = useMemo(() => {
		if (!selectedDoc) return null;
		return selectedDoc.figures.find((f) => f.id === selectedFigureId) ?? selectedDoc.figures[0] ?? null;
	}, [selectedDoc, selectedFigureId]);

	const manualPreviewUrl = useMemo(() => {
		if (!selectedDoc) return "";
		if (pickerKind === "figure" && selectedFigure) {
			return resolveFigureImageUrl(selectedDoc.id, selectedFigure);
		}
		const p = Math.max(1, Math.floor(Number(selectedPageNo) || 1));
		return `/api/library/documents/${encodeURIComponent(selectedDoc.id)}/pages/${p}/image`;
	}, [selectedDoc, pickerKind, selectedFigure, selectedPageNo]);

	const fallbackExcerpts = useMemo<QdvlTextExcerptItem[]>(() => {
		if (serverTextExcerpts.length > 0) return serverTextExcerpts.slice(0, 4);
		return candidates
			.filter((c) => Boolean(c.nearbyText?.trim() || c.heading?.trim()))
			.slice(0, 3)
			.map((c) => ({
				docId: c.docId,
				docTitle: c.docTitle,
				pageNo: c.pageNo ?? 1,
				chapterTitle: c.heading || null,
				snippet: c.nearbyText || c.heading,
				sourceLabel: c.sourceLabel,
			}));
	}, [serverTextExcerpts, candidates]);

	const handlePinActive = async () => {
		if (!activeCandidate || pinBusy) return;
		setPinBusy(true);
		try {
			if (activeCandidate.pinned && onUnpinCandidate) {
				await onUnpinCandidate(activeCandidate);
			} else {
				await onPinCandidate(activeCandidate);
			}
		} finally {
			setPinBusy(false);
		}
	};

	const handleConfirmManualPin = async () => {
		if (!selectedDoc || pinBusy) return;
		setPinBusy(true);
		try {
			if (pickerKind === "figure" && selectedFigure) {
				await onManualPin({
					docId: selectedDoc.id,
					docSha256: selectedDoc.sha256,
					docTitle: selectedDoc.title,
					locatorKind: "figure",
					figureRelPath: selectedFigure.relPath || selectedFigure.assetPath,
					pageNo: selectedFigure.pageNo,
					caption: selectedFigure.caption || `${selectedDoc.title} 插图`,
					sourceLabel: "教材原图",
				});
			} else {
				const parsedPage = Math.max(1, Math.floor(Number(selectedPageNo) || 1));
				const clampedPage =
					selectedDoc.pageCount && selectedDoc.pageCount > 0
						? Math.min(parsedPage, selectedDoc.pageCount)
						: parsedPage;
				await onManualPin({
					docId: selectedDoc.id,
					docSha256: selectedDoc.sha256,
					docTitle: selectedDoc.title,
					locatorKind: "page",
					pageNo: clampedPage,
					caption: `${selectedDoc.title} 第 ${clampedPage} 页`,
					sourceLabel: "教材原页",
				});
			}
			setPickerOpen(false);
		} finally {
			setPinBusy(false);
		}
	};

	const originalPageHref = activeCandidate
		? `/library?docId=${encodeURIComponent(activeCandidate.docId)}${
				activeCandidate.pageNo ? `&page=${activeCandidate.pageNo}` : ""
			}`
		: null;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			{/* Evidence Top Bar */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="truncate text-xs font-semibold">
						教材图证{questionNo ? ` · #${questionNo}` : ""}
					</span>
					<span
						className={cn(
							"shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium",
							sourceBadgeClass(activeCandidate?.sourceLabel ?? "暂缺"),
						)}
					>
						{activeCandidate?.sourceLabel ?? "暂缺"}
					</span>
					{activeCandidate?.pinned && (
						<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
							<PinIcon className="size-2.5" /> 已固定
						</span>
					)}
					{activeCandidate && !activeCandidate.pinned && hasReliableFigure && (
						<span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
							{confidenceLabel(activeCandidate.confidence)}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{hasReliableFigure && (
						<>
							<Button
								type="button"
								size="sm"
								variant={masked ? "default" : "outline"}
								onClick={onToggleMask}
								className="h-7 px-2 text-[11px]"
							>
								{masked ? (
									<>
										<EyeIcon className="mr-1 size-3" /> 显示原图
									</>
								) : (
									<>
										<EyeOffIcon className="mr-1 size-3" /> 遮图回忆
									</>
								)}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="outline"
								onClick={() => setLightboxOpen(true)}
								className="h-7 px-2 text-[11px]"
							>
								<ZoomInIcon className="mr-1 size-3" /> 放大查看
							</Button>
							{originalPageHref && (
								<Link
									href={originalPageHref}
									className="inline-flex h-7 items-center rounded-md border border-input bg-background px-2 text-[11px] font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
								>
									<ExternalLinkIcon className="mr-1 size-3" /> 查看原页
								</Link>
							)}
							<Button
								type="button"
								size="sm"
								variant={activeCandidate?.pinned ? "secondary" : "outline"}
								disabled={pinBusy}
								onClick={() => void handlePinActive()}
								className="h-7 px-2 text-[11px]"
							>
								{pinBusy ? (
									<Loader2Icon className="mr-1 size-3 animate-spin" />
								) : activeCandidate?.pinned ? (
									<PinOffIcon className="mr-1 size-3" />
								) : (
									<PinIcon className="mr-1 size-3" />
								)}
								{activeCandidate?.pinned ? "取消固定" : "固定为本题原图"}
							</Button>
						</>
					)}
					<Button
						type="button"
						size="sm"
						variant={pickerOpen ? "secondary" : "outline"}
						onClick={() => setPickerOpen((prev) => !prev)}
						className="h-7 px-2 text-[11px]"
					>
						<SlidersHorizontalIcon className="mr-1 size-3" /> 手动指定原图/原页
					</Button>
				</div>
			</div>

			{/* Main Content */}
			<div className={cn("flex-1 overflow-y-auto p-3", compact ? "space-y-2.5" : "space-y-3")}>
				{/* Manual Picker Drawer */}
				{pickerOpen && (
					<div className="space-y-2.5 rounded-lg border border-primary/30 bg-primary/5 p-3">
						<div className="flex items-center justify-between gap-2">
							<span className="text-xs font-semibold">手动指定课程教材原图或原页</span>
							<button
								type="button"
								onClick={() => setPickerOpen(false)}
								className="text-[11px] text-muted-foreground hover:text-foreground"
							>
								收起
							</button>
						</div>

						{courseDocuments.length === 0 ? (
							<p className="text-xs text-muted-foreground">
								当前课程尚未导入教材或课件 PDF，请先到「课程资料库」上传教材。
							</p>
						) : (
							<div className="space-y-2.5">
								<div className="flex flex-wrap items-center gap-2">
									<select
										aria-label="选择课程教材"
										value={selectedDoc?.id ?? ""}
										onChange={(e) => {
											const nextDoc = courseDocuments.find((d) => d.id === e.target.value);
											setSelectedDocId(e.target.value);
											if (nextDoc && nextDoc.figures.length > 0) {
												setSelectedFigureId(nextDoc.figures[0]!.id);
											} else {
												setSelectedFigureId("");
											}
										}}
										className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
									>
										{courseDocuments.map((doc) => (
											<option key={doc.id} value={doc.id}>
												{doc.title}（{doc.figures.length} 图
												{doc.pageCount ? ` / ${doc.pageCount} 页` : ""}）
											</option>
										))}
									</select>

									<div className="inline-flex rounded-md border border-input bg-background p-0.5 text-[11px]">
										<button
											type="button"
											onClick={() => setPickerKind("figure")}
											className={cn(
												"rounded px-2 py-1",
												pickerKind === "figure"
													? "bg-primary text-primary-foreground"
													: "text-muted-foreground hover:text-foreground",
											)}
										>
											教材插图
										</button>
										<button
											type="button"
											onClick={() => setPickerKind("page")}
											className={cn(
												"rounded px-2 py-1",
												pickerKind === "page"
													? "bg-primary text-primary-foreground"
													: "text-muted-foreground hover:text-foreground",
											)}
										>
											原始 PDF 页
										</button>
									</div>
								</div>

								{pickerKind === "figure" ? (
									selectedDoc && selectedDoc.figures.length > 0 ? (
										<select
											aria-label="选择教材插图"
											value={selectedFigure?.id ?? ""}
											onChange={(e) => setSelectedFigureId(e.target.value)}
											className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
										>
											{selectedDoc.figures.map((fig, idx) => (
												<option key={fig.id} value={fig.id}>
													#{idx + 1}
													{fig.pageNo ? ` [p.${fig.pageNo}]` : ""}{" "}
													{fig.caption ? fig.caption.slice(0, 70) : fig.id}
												</option>
											))}
										</select>
									) : (
										<p className="text-[11px] text-muted-foreground">
											该教材暂无提取插图，可切换为「原始 PDF 页」直接指定页码。
										</p>
									)
								) : (
									<div className="flex items-center gap-2">
										<label htmlFor="qdvl-manual-page" className="text-xs text-muted-foreground">
											页码
										</label>
										<Input
											id="qdvl-manual-page"
											type="number"
											min={1}
											max={selectedDoc?.pageCount ?? undefined}
											value={selectedPageNo}
											onChange={(e) => setSelectedPageNo(e.target.value)}
											className="h-8 w-24 text-xs"
										/>
										{selectedDoc?.pageCount && (
											<span className="text-[11px] text-muted-foreground">
												/ 共 {selectedDoc.pageCount} 页
											</span>
										)}
									</div>
								)}

								{manualPreviewUrl && (
									<div className="flex items-center gap-3 rounded-md border border-border bg-background p-2">
										{/* eslint-disable-next-line @next/next/no-img-element */}
										<img
											src={manualPreviewUrl}
											alt="手动指定预览"
											className="h-16 w-24 shrink-0 rounded border border-border object-contain bg-muted/30"
										/>
										<div className="min-w-0 flex-1 text-[11px]">
											<div data-lhzh-skip="" className="truncate font-medium">
												{pickerKind === "figure"
													? selectedFigure?.caption || selectedDoc?.title
													: `${selectedDoc?.title} · 第 ${selectedPageNo || 1} 页`}
											</div>
											<div className="mt-1">
												<Button
													type="button"
													size="sm"
													disabled={
														pinBusy ||
														(pickerKind === "figure" && (!selectedDoc || !selectedFigure))
													}
													onClick={() => void handleConfirmManualPin()}
													className="h-7 px-2.5 text-[11px]"
												>
													{pinBusy ? (
														<Loader2Icon className="mr-1 size-3 animate-spin" />
													) : (
														<CheckIcon className="mr-1 size-3" />
													)}
													固定为本题原图
												</Button>
											</div>
										</div>
									</div>
								)}
							</div>
						)}
					</div>
				)}

				{loading ? (
					<div className="flex min-h-48 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-6 text-xs text-muted-foreground">
						<Loader2Icon className="size-5 animate-spin" />
						<span>正在匹配当前课程教材原图…</span>
					</div>
				) : error ? (
					<div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
						{error}
					</div>
				) : !questionId ? (
					<div className="flex min-h-48 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
						<BookOpenIcon className="size-6 opacity-60" />
						<span>选择一道原题后，这里会展示对应的教材原图与原页定位。</span>
					</div>
				) : hasReliableFigure && activeCandidate ? (
					<>
						{/* Active Figure Viewport */}
						<div className="relative overflow-hidden rounded-lg border border-border bg-muted/20">
							<div
								className={cn(
									"relative flex items-center justify-center overflow-hidden p-2",
									compact ? "max-h-56" : "min-h-60 max-h-[52vh]",
								)}
							>
								{/* eslint-disable-next-line @next/next/no-img-element */}
								<img
									src={activeCandidate.imageUrl}
									alt={activeCandidate.caption || activeCandidate.docTitle}
									onClick={() => {
										if (!masked) setLightboxOpen(true);
									}}
									className={cn(
										"max-w-full rounded object-contain transition-all duration-200",
										compact ? "max-h-52" : "max-h-[48vh]",
										masked
											? "pointer-events-none scale-105 select-none blur-xl opacity-25"
											: "cursor-zoom-in",
									)}
								/>

								{masked && (
									<div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/70 p-4 text-center backdrop-blur-xs">
										<EyeOffIcon className="size-5 text-muted-foreground" />
										<p className="text-xs font-medium text-foreground">
											遮图回忆模式已开启
										</p>
										<p className="max-w-xs text-[11px] text-muted-foreground">
											先在脑中回想结构位置、名称与机制，再揭晓教材原图核对。
										</p>
										<Button
											type="button"
											size="sm"
											onClick={onToggleMask}
											className="mt-1 h-7 px-3 text-xs"
										>
											<EyeIcon className="mr-1.5 size-3.5" /> 揭晓原图
										</Button>
									</div>
								)}
							</div>

							{/* Caption & Metadata */}
							<div className="border-t border-border bg-background/90 px-3 py-2 text-xs">
								<div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
									<span data-lhzh-skip="" className="truncate font-medium text-foreground/90">
										{activeCandidate.docTitle}
									</span>
									{activeCandidate.pageNo !== null && (
										<span className="shrink-0 font-mono">p.{activeCandidate.pageNo}</span>
									)}
								</div>
								{!masked ? (
									<>
										{activeCandidate.caption && (
											<p
												data-lhzh-skip=""
												className="mt-1 text-xs leading-relaxed text-foreground"
											>
												{activeCandidate.caption}
											</p>
										)}
										{activeCandidate.heading && (
											<p
												data-lhzh-skip=""
												className="mt-1 text-[11px] text-muted-foreground"
											>
												章节：{activeCandidate.heading}
											</p>
										)}
										{activeCandidate.reasons.length > 0 && (
											<div className="mt-1.5 flex flex-wrap gap-1">
												{activeCandidate.reasons.slice(0, 4).map((r, i) => (
													<span
														key={`${r}-${i}`}
														data-lhzh-skip=""
														className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
													>
														{r}
													</span>
												))}
											</div>
										)}
									</>
								) : (
									<p className="mt-1 text-[11px] italic text-muted-foreground">
										图注与章节提示已隐藏（遮图回忆中）
									</p>
								)}
							</div>
						</div>

						{/* Candidate Thumbnail Strip */}
						{candidates.length > 1 && (
							<div className="space-y-1.5">
								<div className="flex items-center justify-between text-[11px] text-muted-foreground">
									<span>候选教材图证（{candidates.length}）</span>
									<span>点击切换，满意后可固定为本题原图</span>
								</div>
								<div className="flex gap-2 overflow-x-auto pb-1">
									{candidates.map((cand, idx) => {
										const isActive = idx === activeIndex;
										return (
											<button
												key={cand.id}
												type="button"
												onClick={() => setActiveIndex(idx)}
												className={cn(
													"group relative flex w-28 shrink-0 flex-col overflow-hidden rounded-md border bg-background text-left transition",
													isActive
														? "border-primary ring-1 ring-primary"
														: "border-border hover:border-foreground/40",
												)}
											>
												<div className="relative h-16 w-full bg-muted/30">
													{cand.imageUrl ? (
														/* eslint-disable-next-line @next/next/no-img-element */
														<img
															src={cand.imageUrl}
															alt={cand.caption || cand.docTitle}
															className={cn(
																"h-full w-full object-cover",
																masked && "blur-md opacity-30",
															)}
														/>
													) : (
														<div className="flex h-full items-center justify-center text-[10px] text-muted-foreground">
															无图
														</div>
													)}
													{cand.pinned && (
														<span className="absolute right-1 top-1 rounded bg-primary px-1 py-0.5 text-[9px] text-primary-foreground">
															固定
														</span>
													)}
												</div>
												<div className="px-1.5 py-1 text-[10px]">
													<div className="truncate font-medium text-foreground">
														{cand.sourceLabel}
														{cand.pageNo ? ` · p.${cand.pageNo}` : ""}
													</div>
													{!masked && (
														<div
															data-lhzh-skip=""
															className="truncate text-muted-foreground"
														>
															{cand.caption || cand.docTitle}
														</div>
													)}
												</div>
											</button>
										);
									})}
								</div>
							</div>
						)}
					</>
				) : (
					/* Fallback: No reliable figure */
					<div className="space-y-3 rounded-lg border border-dashed border-border bg-muted/20 p-4">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-2">
								<span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
									暂缺
								</span>
								<span className="text-xs font-medium text-foreground">
									暂未自动匹配到可靠的教材原图
								</span>
							</div>
							<Button
								type="button"
								size="sm"
								variant="outline"
								onClick={() => setPickerOpen(true)}
								className="h-7 px-2.5 text-[11px]"
							>
								<SlidersHorizontalIcon className="mr-1 size-3" /> 手动指定原图/原页
							</Button>
						</div>
						<p className="text-[11px] leading-relaxed text-muted-foreground">
							系统不会伪造教材插图或页码。你可以直接点击「手动指定原图/原页」从当前课程的教材中固定对应插图或原始 PDF 页。
						</p>

						{fallbackExcerpts.length > 0 && (
							<div className="space-y-2 border-t border-border pt-3">
								<div className="text-[11px] font-medium text-foreground">
									教材相关文本摘录（仅供参考定位）
								</div>
								{fallbackExcerpts.map((item, idx) => (
									<div
										key={`${item.docId}-${item.pageNo}-${idx}`}
										className="rounded-md border border-border bg-background p-2.5 text-xs"
									>
										<div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
											<span data-lhzh-skip="" className="truncate font-medium text-foreground">
												{item.docTitle}
												{item.chapterTitle ? ` · ${item.chapterTitle}` : ""}
											</span>
											{item.pageNo > 0 && (
												<Link
													href={`/library?docId=${encodeURIComponent(item.docId)}&page=${item.pageNo}`}
													className="shrink-0 font-mono text-primary hover:underline"
												>
													查看 p.{item.pageNo}
												</Link>
											)}
										</div>
										{item.snippet && (
											<p
												data-lhzh-skip=""
												className="mt-1 line-clamp-4 whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/85"
											>
												{item.snippet}
											</p>
										)}
									</div>
								))}
							</div>
						)}
					</div>
				)}
			</div>

			{/* Lightbox */}
			{lightboxOpen && activeCandidate && hasReliableFigure && (
				<ImageLightbox
					src={activeCandidate.imageUrl}
					alt={activeCandidate.caption || activeCandidate.docTitle}
					pageNo={activeCandidate.pageNo}
					onClose={() => setLightboxOpen(false)}
				/>
			)}
		</div>
	);
}
