"use client";

import { useEffect, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, Maximize2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface PdfPageCompareProps {
	docId: string;
	page: number;
	pageCount: number;
	onPageChange: (page: number) => void;
	onZoom: (src: string, caption: string) => void;
	variant: "inline" | "side";
}

export function PdfPageCompare({
	docId,
	page,
	pageCount,
	onPageChange,
	onZoom,
	variant,
}: PdfPageCompareProps) {
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const maxPage = pageCount > 0 ? pageCount : Math.max(page, 1);
	const safePage = Math.max(1, Math.min(page, maxPage));
	const src = `/api/library/documents/${encodeURIComponent(docId)}/pages/${safePage}/image`;

	useEffect(() => {
		setLoading(true);
		setError(null);
	}, [src]);

	return (
		<div
			className={cn(
				"flex flex-col rounded-md border border-border bg-muted/20",
				variant === "side" && "sticky top-0 self-start max-h-[calc(100vh-14rem)]",
			)}
		>
			<div className="flex items-center justify-between gap-2 border-b border-border/70 px-2.5 py-1.5 text-[11px]">
				<span className="font-medium text-foreground whitespace-nowrap">原书对照 P.{safePage}</span>
				<div className="flex items-center gap-1">
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={safePage <= 1}
						onClick={() => onPageChange(Math.max(1, safePage - 1))}
						className="h-6 w-6 p-0"
						title="上一页"
					>
						<ChevronLeftIcon className="size-3.5" />
					</Button>
					<span className="font-mono text-[10px] text-muted-foreground whitespace-nowrap">
						{safePage} / {pageCount > 0 ? pageCount : "?"}
					</span>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={pageCount > 0 && safePage >= pageCount}
						onClick={() => onPageChange(safePage + 1)}
						className="h-6 w-6 p-0"
						title="下一页"
					>
						<ChevronRightIcon className="size-3.5" />
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() => onZoom(src, `原书 P.${safePage}`)}
						className="h-6 w-6 p-0"
						title="放大查看"
					>
						<Maximize2Icon className="size-3" />
					</Button>
				</div>
			</div>

			<div className="relative flex min-h-[180px] flex-1 items-center justify-center overflow-auto bg-background/60 p-2">
				{loading && !error && (
					<div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
						<Loader2Icon className="size-3.5 animate-spin" /> 正在渲染原页…
					</div>
				)}
				{error ? (
					<p className="px-3 py-6 text-center text-[11px] text-destructive">{error}</p>
				) : (
					// eslint-disable-next-line @next/next/no-img-element
					<img
						src={src}
						alt={`原书第 ${safePage} 页`}
						onLoad={() => setLoading(false)}
						onError={() => {
							setLoading(false);
							setError("原页渲染失败");
						}}
						onClick={() => onZoom(src, `原书 P.${safePage}`)}
						className={cn(
							"cursor-zoom-in rounded object-contain",
							loading && "hidden",
							variant === "inline" ? "max-h-[60vh] w-full" : "max-h-[calc(100vh-18rem)] w-full",
						)}
					/>
				)}
			</div>
		</div>
	);
}
