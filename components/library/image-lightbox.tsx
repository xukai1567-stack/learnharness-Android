"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcwIcon, SparklesIcon, XIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface ImageLightboxProps {
	src: string;
	alt?: string;
	pageNo?: number | null;
	onClose: () => void;
	onAskImage?: (src: string, alt?: string) => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.2;

function clampScale(value: number): number {
	return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(value.toFixed(2))));
}

export function ImageLightbox({
	src,
	alt,
	pageNo,
	onClose,
	onAskImage,
}: ImageLightboxProps) {
	const [scale, setScale] = useState(1);
	const [offset, setOffset] = useState({ x: 0, y: 0 });
	const [isDragging, setIsDragging] = useState(false);

	const pinchRef = useRef<{ startDist: number; startScale: number } | null>(null);
	const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
	const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

	const resetZoom = useCallback(() => {
		setScale(1);
		setOffset({ x: 0, y: 0 });
	}, []);

	const toggleDoubleZoom = useCallback(() => {
		setScale((prev) => {
			if (prev > 1.05) {
				setOffset({ x: 0, y: 0 });
				return 1;
			}
			return DOUBLE_TAP_SCALE;
		});
	}, []);

	const adjustZoom = useCallback((delta: number) => {
		setScale((prev) => {
			const next = clampScale(prev + delta);
			if (next <= 1) setOffset({ x: 0, y: 0 });
			return next;
		});
	}, []);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
			} else if (e.key === "+" || e.key === "=") {
				adjustZoom(0.5);
			} else if (e.key === "-") {
				adjustZoom(-0.5);
			} else if (e.key === "0") {
				resetZoom();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, adjustZoom, resetZoom]);

	const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
		if (e.touches.length === 2) {
			const t1 = e.touches[0]!;
			const t2 = e.touches[1]!;
			const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
			pinchRef.current = { startDist: Math.max(1, dist), startScale: scale };
			dragRef.current = null;
			setIsDragging(false);
			return;
		}
		if (e.touches.length === 1) {
			const t = e.touches[0]!;
			const now = Date.now();
			const prevTap = lastTapRef.current;
			if (
				prevTap &&
				now - prevTap.time < 280 &&
				Math.hypot(t.clientX - prevTap.x, t.clientY - prevTap.y) < 36
			) {
				lastTapRef.current = null;
				toggleDoubleZoom();
				return;
			}
			lastTapRef.current = { time: now, x: t.clientX, y: t.clientY };
			if (scale > 1) {
				dragRef.current = {
					startX: t.clientX,
					startY: t.clientY,
					origX: offset.x,
					origY: offset.y,
				};
				setIsDragging(true);
			}
		}
	};

	const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
		if (e.touches.length === 2 && pinchRef.current) {
			const t1 = e.touches[0]!;
			const t2 = e.touches[1]!;
			const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
			const next = clampScale(pinchRef.current.startScale * (dist / pinchRef.current.startDist));
			setScale(next);
			if (next <= 1) setOffset({ x: 0, y: 0 });
			return;
		}
		if (e.touches.length === 1 && dragRef.current && scale > 1) {
			const t = e.touches[0]!;
			setOffset({
				x: dragRef.current.origX + (t.clientX - dragRef.current.startX),
				y: dragRef.current.origY + (t.clientY - dragRef.current.startY),
			});
		}
	};

	const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
		if (e.touches.length < 2) pinchRef.current = null;
		if (e.touches.length === 0) {
			dragRef.current = null;
			setIsDragging(false);
		}
	};

	const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
		if (scale <= 1 || e.button !== 0) return;
		e.preventDefault();
		dragRef.current = {
			startX: e.clientX,
			startY: e.clientY,
			origX: offset.x,
			origY: offset.y,
		};
		setIsDragging(true);
	};

	const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
		if (!dragRef.current || scale <= 1) return;
		setOffset({
			x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
			y: dragRef.current.origY + (e.clientY - dragRef.current.startY),
		});
	};

	const endMouseDrag = () => {
		if (dragRef.current) {
			dragRef.current = null;
			setIsDragging(false);
		}
	};

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label="原图放大预览"
			className="fixed inset-0 z-50 flex flex-col bg-black/90 text-white backdrop-blur-xs"
		>
			{/* Top Toolbar */}
			<div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2.5 text-xs sm:px-4">
				<div className="flex items-center gap-1.5">
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={scale <= MIN_SCALE}
						onClick={() => adjustZoom(-0.5)}
						className="h-8 w-8 p-0 text-white hover:bg-white/15"
						aria-label="缩小"
					>
						<ZoomOutIcon className="size-4" />
					</Button>
					<button
						type="button"
						onClick={resetZoom}
						title="重置缩放"
						className="inline-flex min-w-14 items-center justify-center gap-1 rounded bg-white/10 px-2 py-1 font-mono text-[11px] hover:bg-white/20"
					>
						<span>{Math.round(scale * 100)}%</span>
						{scale > 1 && <RotateCcwIcon className="size-3 opacity-80" />}
					</button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={scale >= MAX_SCALE}
						onClick={() => adjustZoom(0.5)}
						className="h-8 w-8 p-0 text-white hover:bg-white/15"
						aria-label="放大"
					>
						<ZoomInIcon className="size-4" />
					</Button>
					<span className="ml-1 hidden text-[11px] text-white/60 sm:inline">
						双击缩放 · 双指捏合 · 放大后拖动
					</span>
				</div>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					onClick={onClose}
					className="h-8 w-8 p-0 text-white hover:bg-white/15"
					aria-label="关闭原图"
				>
					<XIcon className="size-4" />
				</Button>
			</div>

			{/* Interactive Zoom/Pan Viewport */}
			<div
				className="relative flex flex-1 items-center justify-center overflow-hidden p-4 touch-none select-none"
				style={{ cursor: scale > 1 ? (isDragging ? "grabbing" : "grab") : "zoom-in" }}
				onClick={(e) => {
					if (e.target === e.currentTarget && scale <= 1) onClose();
				}}
				onDoubleClick={toggleDoubleZoom}
				onTouchStart={handleTouchStart}
				onTouchMove={handleTouchMove}
				onTouchEnd={handleTouchEnd}
				onMouseDown={handleMouseDown}
				onMouseMove={handleMouseMove}
				onMouseUp={endMouseDrag}
				onMouseLeave={endMouseDrag}
			>
				{/* eslint-disable-next-line @next/next/no-img-element */}
				<img
					src={src}
					alt={alt || "教材插图"}
					draggable={false}
					style={{
						transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
						transition: isDragging || pinchRef.current ? "none" : "transform 160ms ease-out",
					}}
					className="max-h-full max-w-full rounded object-contain will-change-transform"
				/>
			</div>

			{/* Bottom Caption & Ask AI Footer */}
			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-black/70 px-3 py-3 text-xs sm:px-4">
				<div className="min-w-0 flex-1">
					{alt && <div className="truncate font-medium text-white/95">{alt}</div>}
					{pageNo !== null && pageNo !== undefined && (
						<div className="mt-0.5 font-mono text-[11px] text-white/70">原始 PDF 第 {pageNo} 页</div>
					)}
				</div>
				{onAskImage && (
					<Button
						type="button"
						size="sm"
						onClick={() => {
							onClose();
							onAskImage(src, alt);
						}}
						className="h-8 shrink-0 whitespace-nowrap bg-white text-black hover:bg-white/90"
					>
						<SparklesIcon className="mr-1.5 size-3.5" /> 问 AI 这张图
					</Button>
				)}
			</div>
		</div>
	);
}
