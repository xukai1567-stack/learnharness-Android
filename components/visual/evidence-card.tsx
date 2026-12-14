"use client";

import React, { useState } from "react";
import { BookOpen, Crop, ExternalLink, Globe, Maximize2, Presentation, Sparkles, X } from "lucide-react";

export interface VisualEvidenceSnapshotItem {
	id: string;
	docId?: string;
	docSha256?: string;
	parseVersion?: string;
	assetDigest?: string;
	page: number | null;
	chapter?: string;
	docTitle: string;
	sourceKind: "textbook" | "slides" | "page_crop" | "wikimedia" | "web_search";
	matchBasis?: "local_caption_match" | "web_reference";
	imageUrl: string;
	cachedUrl?: string;
	caption: string;
	whereToLook?: string;
	sourceUrl?: string;
}

export interface InlineDiagramBlock {
	kind: "svg" | "mermaid" | "html";
	code: string;
	title?: string;
}

export interface EvidenceCardProps {
	summary?: string;
	items: VisualEvidenceSnapshotItem[];
	inlineDiagram?: InlineDiagramBlock;
	onJumpToSource?: (item: VisualEvidenceSnapshotItem) => void;
}

function sourceKindMeta(kind: VisualEvidenceSnapshotItem["sourceKind"]) {
	switch (kind) {
		case "textbook":
			return { label: "教材原图", icon: BookOpen, toneClass: "bg-blue-500/12 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300" };
		case "slides":
			return { label: "课件原图", icon: Presentation, toneClass: "bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-300" };
		case "page_crop":
			return { label: "原页裁图", icon: Crop, toneClass: "bg-emerald-500/12 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-300" };
		case "wikimedia":
			return { label: "Wikimedia 参考图", icon: Globe, toneClass: "bg-violet-500/12 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300" };
		case "web_search":
			return { label: "联网参考图", icon: Globe, toneClass: "bg-slate-500/12 text-slate-600 dark:bg-slate-400/15 dark:text-slate-300" };
	}
}

export function EvidenceCard({
	summary,
	items,
	inlineDiagram,
	onJumpToSource,
}: EvidenceCardProps) {
	const [lightboxItem, setLightboxItem] =
		useState<VisualEvidenceSnapshotItem | null>(null);

	if (items.length === 0 && !inlineDiagram) {
		return null;
	}

	const displayItems = items.slice(0, 2);

	return (
		<div
			data-lhzh-skip="true"
			className="my-2 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs"
		>
			{summary ? (
				<p className="mb-2 font-medium text-foreground">{summary}</p>
			) : null}

			{displayItems.length > 0 ? (
				<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
					{displayItems.map((item) => {
						const src = item.cachedUrl || item.imageUrl;
						const isTextbook =
							item.sourceKind === "textbook" ||
							item.sourceKind === "slides" ||
							item.sourceKind === "page_crop";
						const sourceMeta = sourceKindMeta(item.sourceKind);
						const SourceIcon = sourceMeta.icon;

						return (
							<div
								key={item.id}
								className="flex flex-col overflow-hidden rounded-lg border border-border/60 bg-background"
							>
								<button
									type="button"
									onClick={() => setLightboxItem(item)}
									className="group relative flex h-40 w-full items-center justify-center overflow-hidden bg-muted/40"
									title="点击放大"
								>
									<img
										src={src}
										alt={item.caption || item.docTitle}
										className="h-full w-full object-contain transition-transform group-hover:scale-[1.02]"
									/>
									<span
										className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md bg-background/85 text-muted-foreground shadow-sm transition-colors group-hover:text-foreground"
										aria-hidden="true"
									>
										<Maximize2 className="h-3.5 w-3.5" strokeWidth={1.5} />
									</span>
								</button>

								<div className="flex flex-1 flex-col gap-1.5 p-2">
									<div className="flex flex-wrap items-center gap-1">
										<span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap shrink-0 ${sourceMeta.toneClass}`}>
											<SourceIcon className="h-3 w-3 shrink-0" strokeWidth={1.5} />
											<span>{sourceMeta.label}</span>
										</span>
										{item.page !== null ? (
											<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
												p.{item.page}
											</span>
										) : null}
										{item.chapter ? (
											<span className="truncate text-[10px] text-muted-foreground">
												{item.chapter}
											</span>
										) : null}
									</div>

									{item.caption ? (
										<p className="line-clamp-2 text-[11px] text-foreground/90">
											{item.caption}
										</p>
									) : null}

									{item.whereToLook ? (
										<p className="text-[11px] text-muted-foreground">
											<span className="font-medium text-foreground">看哪里：</span>
											{item.whereToLook}
										</p>
									) : null}

									<div className="mt-auto flex flex-wrap items-center justify-between gap-1 pt-1">
										{isTextbook && onJumpToSource ? (
											<button
												type="button"
												onClick={() => onJumpToSource(item)}
												className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
											>
												<ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.5} />
												{item.docTitle}
												{item.page !== null ? ` · 第 ${item.page} 页` : ""}
											</button>
										) : item.sourceUrl ? (
											<a
												href={item.sourceUrl}
												target="_blank"
												rel="noreferrer"
												className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
											>
												<ExternalLink className="h-3 w-3 shrink-0" strokeWidth={1.5} />
												{item.docTitle}
											</a>
										) : (
											<span className="truncate text-[11px] text-muted-foreground">
												{item.docTitle}
											</span>
										)}

										{isTextbook ? (
											<button
												type="button"
												disabled
												title="即将支持（需生图模型）"
												className="inline-flex cursor-not-allowed items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-60"
											>
												<Sparkles className="h-2.5 w-2.5 shrink-0" strokeWidth={1.5} />
												AI 重绘（即将支持/需生图模型）
											</button>
										) : null}
									</div>
								</div>
							</div>
						);
					})}
				</div>
			) : null}

			{inlineDiagram ? (
				<div className="mt-2 rounded-lg border border-border/60 bg-background p-2">
					{inlineDiagram.title ? (
						<div className="mb-1 text-[11px] font-medium text-foreground">
							{inlineDiagram.title}
						</div>
					) : null}
					{inlineDiagram.kind === "svg" ? (
						<div
							className="max-h-72 overflow-auto"
							dangerouslySetInnerHTML={{ __html: inlineDiagram.code }}
						/>
					) : inlineDiagram.kind === "html" ? (
						<iframe
							title={inlineDiagram.title || "Interactive Diagram"}
							sandbox="allow-scripts"
							srcDoc={inlineDiagram.code}
							className="h-64 w-full rounded border border-border/40 bg-white"
						/>
					) : (
						<pre className="overflow-x-auto rounded bg-muted/50 p-2 text-[11px] text-foreground">
							<code>{inlineDiagram.code}</code>
						</pre>
					)}
				</div>
			) : null}

			{lightboxItem ? (
				<div
					role="dialog"
					aria-modal="true"
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
					onClick={() => setLightboxItem(null)}
				>
					<div
						className="relative max-h-[90vh] max-w-4xl overflow-auto rounded-xl bg-background p-3 shadow-xl"
						onClick={(e) => e.stopPropagation()}
					>
						<button
							type="button"
							onClick={() => setLightboxItem(null)}
							className="absolute right-2 top-2 rounded-full bg-muted p-1 text-foreground hover:bg-muted/80"
							aria-label="关闭大图"
						>
							<X className="h-4 w-4" strokeWidth={1.5} />
						</button>
						<img
							src={lightboxItem.cachedUrl || lightboxItem.imageUrl}
							alt={lightboxItem.caption || lightboxItem.docTitle}
							className="max-h-[75vh] w-auto object-contain"
						/>
						<div className="mt-2 text-xs text-muted-foreground">
							{lightboxItem.docTitle}
							{lightboxItem.page !== null ? ` · p.${lightboxItem.page}` : ""}
							{lightboxItem.caption ? ` — ${lightboxItem.caption}` : ""}
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}
