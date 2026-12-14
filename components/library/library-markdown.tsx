"use client";

import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { SparklesIcon, XIcon } from "lucide-react";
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

const BASE_MARK_CLASS = "rounded-xs bg-amber-300/60 px-0.5 text-foreground dark:bg-amber-400/35";
const ACTIVE_MARK_CLASS =
	"rounded-xs bg-amber-500 px-0.5 font-medium text-black ring-2 ring-amber-500/60 dark:bg-amber-400 dark:text-black";

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "MARK"]);

function shouldSkipTextNode(node: Text): boolean {
	if (!node.nodeValue || !node.nodeValue.trim()) return true;
	let el: HTMLElement | null = node.parentElement;
	while (el) {
		if (SKIP_TAGS.has(el.tagName)) return true;
		if (
			el.classList.contains("katex") ||
			el.classList.contains("katex-mathml") ||
			el.classList.contains("katex-html") ||
			el.tagName === "SVG" ||
			el.tagName === "MATH"
		) {
			return true;
		}
		if (el.hasAttribute("data-library-content")) break;
		el = el.parentElement;
	}
	return false;
}

function unwrapSearchMarks(root: HTMLElement): void {
	const marks = root.querySelectorAll("mark[data-lh-search-hit='true']");
	if (marks.length === 0) return;
	const parents = new Set<Node>();
	for (const mark of marks) {
		const parent = mark.parentNode;
		if (!parent) continue;
		const textNode = document.createTextNode(mark.textContent ?? "");
		parent.replaceChild(textNode, mark);
		parents.add(parent);
	}
	for (const parent of parents) {
		parent.normalize();
	}
}

function applySearchMarks(root: HTMLElement, query: string): number {
	const needle = query.trim().toLowerCase();
	if (!needle) return 0;

	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const textNodes: Text[] = [];
	let current = walker.nextNode();
	while (current) {
		const textNode = current as Text;
		if (!shouldSkipTextNode(textNode) && textNode.nodeValue!.toLowerCase().includes(needle)) {
			textNodes.push(textNode);
		}
		current = walker.nextNode();
	}

	let totalHits = 0;
	for (const textNode of textNodes) {
		const raw = textNode.nodeValue ?? "";
		const lower = raw.toLowerCase();
		const parent = textNode.parentNode;
		if (!parent) continue;

		const frag = document.createDocumentFragment();
		let cursor = 0;
		let idx = lower.indexOf(needle, cursor);
		while (idx !== -1) {
			if (idx > cursor) {
				frag.appendChild(document.createTextNode(raw.slice(cursor, idx)));
			}
			const mark = document.createElement("mark");
			mark.setAttribute("data-lh-search-hit", "true");
			mark.className = BASE_MARK_CLASS;
			mark.textContent = raw.slice(idx, idx + needle.length);
			frag.appendChild(mark);
			totalHits += 1;
			cursor = idx + needle.length;
			idx = lower.indexOf(needle, cursor);
		}
		if (cursor < raw.length) {
			frag.appendChild(document.createTextNode(raw.slice(cursor)));
		}
		parent.replaceChild(frag, textNode);
	}

	return totalHits;
}

/**
 * Rich Course Library Markdown + LaTeX + Table reader reusing LearnHarness's
 * native Streamdown pipeline with clickable zoomable figures.
 */
export function LibraryMarkdown({
	text,
	onImageClick,
	onAskSelection,
	searchQuery,
	activeMatchIndex = 0,
	onMatchCountChange,
	readerClassName,
}: {
	text: string;
	onImageClick?: ImageClickHandler;
	onAskSelection?: (selectedText: string) => void;
	searchQuery?: string;
	activeMatchIndex?: number;
	onMatchCountChange?: (count: number) => void;
	readerClassName?: string;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const onMatchCountChangeRef = useRef(onMatchCountChange);
	const [selectedText, setSelectedText] = useState("");

	useEffect(() => {
		onMatchCountChangeRef.current = onMatchCountChange;
	}, [onMatchCountChange]);

	useEffect(() => {
		const root = containerRef.current;
		if (!root || typeof document === "undefined") return;
		unwrapSearchMarks(root);
		const trimmed = searchQuery?.trim() ?? "";
		if (!trimmed) {
			onMatchCountChangeRef.current?.(0);
			return;
		}
		const count = applySearchMarks(root, trimmed);
		onMatchCountChangeRef.current?.(count);
		return () => {
			unwrapSearchMarks(root);
		};
	}, [searchQuery, text]);

	useEffect(() => {
		const root = containerRef.current;
		if (!root || typeof document === "undefined") return;
		const marks = root.querySelectorAll<HTMLElement>("mark[data-lh-search-hit='true']");
		if (marks.length === 0) return;
		const safeIndex = ((activeMatchIndex % marks.length) + marks.length) % marks.length;
		marks.forEach((mark, idx) => {
			if (idx === safeIndex) {
				mark.setAttribute("data-lh-search-active", "true");
				mark.className = ACTIVE_MARK_CLASS;
			} else {
				mark.removeAttribute("data-lh-search-active");
				mark.className = BASE_MARK_CLASS;
			}
		});
		const activeEl = marks[safeIndex];
		if (activeEl && typeof activeEl.scrollIntoView === "function") {
			activeEl.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
		}
	}, [activeMatchIndex, searchQuery, text]);

	useEffect(() => {
		if (!onAskSelection || typeof document === "undefined") {
			setSelectedText("");
			return;
		}
		let timer: ReturnType<typeof setTimeout> | null = null;
		const checkSelection = () => {
			const sel = window.getSelection();
			const root = containerRef.current;
			if (!sel || sel.isCollapsed || !root || !sel.anchorNode || !sel.focusNode) {
				setSelectedText("");
				return;
			}
			if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) {
				setSelectedText("");
				return;
			}
			const clean = sel.toString().replace(/\s+/g, " ").trim();
			if (clean.length >= 6 && clean.length <= 1200) {
				setSelectedText(clean);
			} else {
				setSelectedText("");
			}
		};
		const onSelectionChange = () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(checkSelection, 150);
		};
		document.addEventListener("selectionchange", onSelectionChange);
		return () => {
			if (timer) clearTimeout(timer);
			document.removeEventListener("selectionchange", onSelectionChange);
		};
	}, [onAskSelection]);

	return (
		<LibraryImageClickContext.Provider value={onImageClick}>
			<MarkdownDisplayOnlyContext.Provider value={true}>
				<div
					ref={containerRef}
					className={cn("max-w-none break-words", readerClassName || "prose-sm text-sm leading-relaxed")}
					data-lhzh-skip=""
					data-library-content=""
				>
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
				{selectedText && onAskSelection && (
					<div className="fixed bottom-5 right-5 z-40 flex items-center gap-1 rounded-full border border-border bg-background/95 p-1 shadow-lg backdrop-blur">
						<button
							type="button"
							onClick={() => {
								const q = selectedText;
								setSelectedText("");
								window.getSelection()?.removeAllRanges();
								onAskSelection(q);
							}}
							className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
						>
							<SparklesIcon className="size-3.5" /> 问 AI 导师
						</button>
						<button
							type="button"
							onClick={() => {
								setSelectedText("");
								window.getSelection()?.removeAllRanges();
							}}
							aria-label="清除选中"
							className="rounded-full p-1 text-muted-foreground hover:text-foreground"
						>
							<XIcon className="size-3.5" />
						</button>
					</div>
				)}
			</MarkdownDisplayOnlyContext.Provider>
		</LibraryImageClickContext.Provider>
	);
}
