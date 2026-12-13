"use client";

import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import type { ExtraProps } from "streamdown";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { MarkdownDisplayOnlyContext, mdComponents } from "@/components/md-blocks";
import { cn } from "@/lib/utils";

type ImageClickHandler = (src: string, alt?: string) => void;
const LibraryImageClickContext = createContext<ImageClickHandler | undefined>(undefined);

function LibraryMarkdownImage({
	className,
	src,
	alt,
	node: _node,
	onLoad,
	onError,
	...props
}: ComponentProps<"img"> & ExtraProps) {
	const onImageClick = useContext(LibraryImageClickContext);
	const image = useRef<HTMLImageElement>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		if (image.current?.complete) setFailed(image.current.naturalWidth === 0);
	}, []);

	const fallback = failed && props.width == null && props.height == null;
	if (!src || typeof src !== "string") return null;

	return (
		<div className="group relative my-3 inline-block max-w-full" data-streamdown="image-wrapper">
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img
				alt={alt}
				loading="lazy"
				className={cn(
					"max-h-80 max-w-full rounded-lg border border-border/60 bg-background object-contain cursor-zoom-in transition-transform active:scale-[0.99]",
					fallback && "hidden",
					className,
				)}
				data-streamdown="image"
				onClick={() => {
					if (!fallback) onImageClick?.(src, typeof alt === "string" ? alt : undefined);
				}}
				onError={(event) => { setFailed(true); onError?.(event); }}
				onLoad={(event) => { setFailed(false); onLoad?.(event); }}
				ref={image}
				src={src}
				{...props}
			/>
			{fallback && (
				<span className="text-xs italic text-muted-foreground" data-streamdown="image-fallback">
					图片加载失败
				</span>
			)}
		</div>
	);
}

let cachedComponents: (typeof mdComponents & { img: typeof LibraryMarkdownImage }) | undefined;
function getLibraryMdComponents() {
	return (cachedComponents ??= { ...mdComponents, img: LibraryMarkdownImage });
}

const LINK_SAFETY = { enabled: false };

/**
 * Rich Course Library Markdown + LaTeX + Table reader reusing LearnHarness's
 * native Streamdown pipeline with clickable zoomable figures.
 */
export function LibraryMarkdown({
	text,
	onImageClick,
}: {
	text: string;
	onImageClick?: ImageClickHandler;
}) {
	return (
		<LibraryImageClickContext.Provider value={onImageClick}>
			<MarkdownDisplayOnlyContext.Provider value={true}>
				<div className="prose-sm max-w-none break-words text-sm leading-relaxed" data-lhzh-skip="" data-library-content="">
					<ToolContentResponse
						key={text}
						mode="static"
						isAnimating={false}
						controls={false}
						components={getLibraryMdComponents()}
						linkSafety={LINK_SAFETY}
					>
						{text}
					</ToolContentResponse>
				</div>
			</MarkdownDisplayOnlyContext.Provider>
		</LibraryImageClickContext.Provider>
	);
}
