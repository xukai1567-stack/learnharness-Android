/**
 * Pure helpers for splitting oversized textbooks into MinerU-sized pieces and
 * merging the per-piece results back into one document.
 * Browser-safe: no Node.js or IO imports.
 *
 * Page index conventions used throughout (a classic source of off-by-one bugs):
 *   - `SplitRange.startPage` / `endPage` are 1-based and inclusive (human page numbers).
 *   - MinerU `content_list.json` `page_idx` is 0-based *within the uploaded piece*.
 *   - The merged `content_list.json` keeps MinerU's 0-based `page_idx`, but relative to
 *     the ORIGINAL PDF, so the indexer's `page_idx + 1` yields the real global page.
 */

/** MinerU official API: a single file must have at most 200 pages. */
export const MINERU_MAX_PAGES_PER_FILE = 200;
/** MinerU official API: 200 MB per file; keep a safety margin below it. */
export const MINERU_MAX_BYTES_PER_FILE = 190 * 1024 * 1024;
export const DEFAULT_SPLIT_CONCURRENCY = 2;
export const MAX_SPLIT_CONCURRENCY = 4;
export const MIN_SPLIT_PAGES = 10;

export interface SplitRange {
	/** 0-based chunk ordinal in reading order. */
	index: number;
	/** First page, 1-based inclusive, in the ORIGINAL pdf. */
	startPage: number;
	/** Last page, 1-based inclusive, in the ORIGINAL pdf. */
	endPage: number;
	pageCount: number;
}

export function clampSplitMaxPages(value: unknown): number {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : MINERU_MAX_PAGES_PER_FILE;
	return Math.min(MINERU_MAX_PAGES_PER_FILE, Math.max(MIN_SPLIT_PAGES, n));
}

export function clampSplitConcurrency(value: unknown): number {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_SPLIT_CONCURRENCY;
	return Math.min(MAX_SPLIT_CONCURRENCY, Math.max(1, n));
}

/**
 * Balanced, contiguous split: 201 pages → 101 + 100 (never 200 + 1), so no
 * tiny tail piece and every piece stays ≤ `maxPages`.
 */
export function planPageRanges(totalPages: number, maxPages: number): SplitRange[] {
	if (!Number.isInteger(totalPages) || totalPages < 1) throw new Error(`Invalid page count: ${totalPages}`);
	const limit = clampSplitMaxPages(maxPages);
	const pieces = Math.ceil(totalPages / limit);
	const base = Math.floor(totalPages / pieces);
	const extra = totalPages % pieces;
	const ranges: SplitRange[] = [];
	let start = 1;
	for (let i = 0; i < pieces; i++) {
		const size = base + (i < extra ? 1 : 0);
		ranges.push({ index: i, startPage: start, endPage: start + size - 1, pageCount: size });
		start += size;
	}
	return ranges;
}

/** Split one range into two halves (used when a piece is over the byte limit). */
export function bisectRange(range: SplitRange): [SplitRange, SplitRange] {
	if (range.pageCount < 2) throw new Error(`Page ${range.startPage} alone exceeds the size limit and cannot be split further`);
	const firstSize = Math.ceil(range.pageCount / 2);
	const a: SplitRange = { index: range.index, startPage: range.startPage, endPage: range.startPage + firstSize - 1, pageCount: firstSize };
	const b: SplitRange = { index: range.index + 1, startPage: a.endPage + 1, endPage: range.endPage, pageCount: range.pageCount - firstSize };
	return [a, b];
}

/** Re-number `index` after bisection so ordinals are dense and ordered. */
export function renumberRanges(ranges: readonly SplitRange[]): SplitRange[] {
	return ranges.map((r, i) => ({ ...r, index: i }));
}

/** Contiguous, ordered, gap-free and complete coverage of 1..totalPages. */
export function validateRangePartition(ranges: readonly SplitRange[], totalPages: number): string | null {
	if (ranges.length === 0) return "empty split plan";
	let expected = 1;
	for (const r of ranges) {
		if (r.startPage !== expected) return `split plan gap/overlap at page ${expected}`;
		if (r.endPage < r.startPage || r.pageCount !== r.endPage - r.startPage + 1) return `bad range ${r.startPage}-${r.endPage}`;
		expected = r.endPage + 1;
	}
	return expected === totalPages + 1 ? null : `split plan covers ${expected - 1} of ${totalPages} pages`;
}

/** Chunk-local 0-based `page_idx` → global 0-based `page_idx` (or null if outside the chunk). */
export function toGlobalPageIdx(range: SplitRange, localPageIdx: number): number | null {
	if (!Number.isInteger(localPageIdx) || localPageIdx < 0 || localPageIdx >= range.pageCount) return null;
	return range.startPage - 1 + localPageIdx;
}

export function mineruPageLimitExceeded(message: string): boolean {
	return /number of pages exceeds limit|pages? exceeds? (the )?limit|页数.{0,8}(超|限)/i.test(message);
}

// ─── Content list merge ────────────────────────────────────────────────────────

export type ContentItem = Record<string, unknown>;

export interface ShiftReport {
	items: ContentItem[];
	/** Items whose page_idx was missing/invalid and had to be clamped into the chunk. */
	clamped: number;
	/** Global 0-based page indexes that have at least one item. */
	pagesWithContent: Set<number>;
}

export function shiftContentList(items: readonly ContentItem[], range: SplitRange): ShiftReport {
	const out: ContentItem[] = [];
	const pages = new Set<number>();
	let clamped = 0;
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const raw = item.page_idx;
		let global = typeof raw === "number" ? toGlobalPageIdx(range, raw) : null;
		if (global === null) {
			clamped++;
			// Never let a bad index leak into a neighbouring chunk's page range.
			const clampedLocal = typeof raw === "number" && Number.isFinite(raw)
				? Math.min(range.pageCount - 1, Math.max(0, Math.floor(raw)))
				: 0;
			global = range.startPage - 1 + clampedLocal;
		}
		pages.add(global);
		out.push({ ...item, page_idx: global });
	}
	return { items: out, clamped, pagesWithContent: pages };
}

// ─── Markdown merge ────────────────────────────────────────────────────────────

export type MdBlockKind = "text" | "heading" | "table" | "image" | "list" | "code" | "equation" | "empty";

export function classifyMdBlock(block: string): MdBlockKind {
	const t = block.trim();
	if (!t) return "empty";
	if (/^#{1,6}\s/.test(t)) return "heading";
	if (/^<table\b/i.test(t) || t.split("\n").filter((l) => /^\s*\|/.test(l)).length >= 2) return "table";
	if (/^!\[/.test(t) || /^<img\b/i.test(t)) return "image";
	if (/^```/.test(t) || /^~~~/.test(t)) return "code";
	if (/^\$\$/.test(t) || /\$\$\s*$/.test(t)) return "equation";
	if (/^\s*(?:[-*+]|\d+[.)])\s/.test(t)) return "list";
	return "text";
}

function lastBlock(md: string): string {
	const parts = md.trimEnd().split(/\n{2,}/);
	return parts[parts.length - 1] ?? "";
}

function firstBlock(md: string): string {
	const parts = md.trimStart().split(/\n{2,}/);
	return parts[0] ?? "";
}

const TERMINAL_END = /[。！？!?….;；:：”"')）】\]」』》]\s*$/;
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

export interface BoundaryDecision {
	action: "none" | "merged" | "review";
	kind?: "paragraph-continuation" | "paragraph-continuation-uncertain" | "table-continuation";
	/** Separator to place between previous and next markdown when action === "merged". */
	separator: string;
	detail?: string;
}

/**
 * Decide how to stitch the end of one chunk's Markdown to the start of the next.
 * Only merges when it is clearly one paragraph; everything doubtful is flagged
 * for human review instead of being silently altered.
 */
export function decideBoundary(prevMd: string, nextMd: string): BoundaryDecision {
	const tail = lastBlock(prevMd);
	const head = firstBlock(nextMd);
	const tailKind = classifyMdBlock(tail);
	const headKind = classifyMdBlock(head);
	const normal: BoundaryDecision = { action: "none", separator: "\n\n" };

	if (tailKind === "table" && headKind === "table") {
		return { action: "review", kind: "table-continuation", separator: "\n\n", detail: "分片边界两侧均为表格，可能是同一张跨页表格，未自动合并" };
	}
	if (tailKind !== "text" || headKind !== "text") return normal;

	const tailTrim = tail.trimEnd();
	if (TERMINAL_END.test(tailTrim)) return normal;

	const lastChar = tailTrim.slice(-1);
	const headTrim = head.trimStart();
	const firstChar = headTrim.charAt(0);
	if (lastChar === "-" || lastChar === "\u00ad") {
		return { action: "review", kind: "paragraph-continuation-uncertain", separator: "\n\n", detail: "上一分片以连字符结尾，可能存在被拆开的单词，未自动合并" };
	}
	const looksContinuing = CJK.test(firstChar) || /[a-z]/.test(firstChar) || /[,，、;；)）]/.test(firstChar);
	if (!looksContinuing) {
		return { action: "review", kind: "paragraph-continuation-uncertain", separator: "\n\n", detail: "上一分片末尾段落没有结束标点，下一分片以新句子开头，无法确认是否同一段，未自动合并" };
	}
	const separator = CJK.test(lastChar) || CJK.test(firstChar) ? "" : " ";
	return { action: "merged", kind: "paragraph-continuation", separator, detail: "已将跨分片被截断的段落重新接合" };
}

export function reviewMarker(kind: string, fromPage: number, toPage: number): string {
	return `<!-- lh:needs-review kind=${kind} pages=${fromPage}-${toPage} -->`;
}

// ─── Image reference handling ──────────────────────────────────────────────────

export function normalizeImageRef(ref: string): string {
	let s = ref.trim().replace(/\\/g, "/");
	try { s = decodeURIComponent(s); } catch { /* keep raw */ }
	return s.replace(/^(?:\.\/)+/, "");
}

export function isExternalRef(ref: string): boolean {
	return /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/api\/)/i.test(ref.trim());
}

/** Make a collision-free, URL-safe replacement filename for a chunk's image. */
export function chunkImageName(chunkIndex: number, originalBasename: string): string {
	const safe = originalBasename.replace(/[\s#?%\\/:*"<>|]+/g, "_") || "image";
	return `c${String(chunkIndex + 1).padStart(3, "0")}_${safe}`;
}

export interface RewriteImagesResult {
	markdown: string;
	rewritten: number;
	unresolved: string[];
}

/**
 * Rewrite `![](path)` and `<img src="path">` using `resolve` (returns the new
 * library-relative path, or null when the file is unknown).
 */
export function rewriteMarkdownImageRefs(markdown: string, resolve: (ref: string) => string | null): RewriteImagesResult {
	let rewritten = 0;
	const unresolved: string[] = [];
	const handle = (url: string): string => {
		if (!url.trim() || isExternalRef(url)) return url;
		const next = resolve(url);
		if (next === null) { unresolved.push(url.trim()); return url; }
		rewritten++;
		return next;
	};
	const out = markdown
		.replace(/(!\[[^\]]*\]\()([^)]+)(\))/g, (_m, pre: string, inner: string, post: string) => {
			const titleMatch = /^(.*?)(\s+"[^"]*")$/.exec(inner);
			const url = titleMatch ? titleMatch[1]! : inner;
			const title = titleMatch ? titleMatch[2]! : "";
			return `${pre}${handle(url)}${title}${post}`;
		})
		.replace(/(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi, (_m, pre: string, url: string, post: string) => `${pre}${handle(url)}${post}`);
	return { markdown: out, rewritten, unresolved };
}

/** Collect every image reference in a markdown string (markdown + html forms). */
export function collectMarkdownImageRefs(markdown: string): string[] {
	const refs: string[] = [];
	for (const m of markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
		const inner = m[1]!;
		const titleMatch = /^(.*?)(\s+"[^"]*")$/.exec(inner);
		refs.push((titleMatch ? titleMatch[1]! : inner).trim());
	}
	for (const m of markdown.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)) refs.push(m[1]!.trim());
	return refs.filter((r) => r && !isExternalRef(r));
}

// ─── Merge report ──────────────────────────────────────────────────────────────

export interface MergeReviewItem {
	kind: string;
	fromPage: number;
	toPage: number;
	detail: string;
}

export interface MergeChunkReport {
	index: number;
	startPage: number;
	endPage: number;
	pageCount: number;
	items: number;
	pagesWithContent: number;
	clampedItems: number;
	imageCount: number;
}

export interface MergeReport {
	version: 1;
	status: "complete" | "needs_review";
	totalPages: number;
	chunkCount: number;
	chunks: MergeChunkReport[];
	/** 1-based pages that produced no content item (blank pages, or parse gaps). */
	emptyPages: number[];
	pagesWithContent: number;
	autoMerged: MergeReviewItem[];
	needsReview: MergeReviewItem[];
	images: { total: number; renamed: number; unresolvedRefs: string[] };
	generatedAt: string;
}

/** Compact "1-5, 9, 20-22" formatter for page lists shown to users. */
export function formatPageRanges(pages: readonly number[]): string {
	const sorted = [...new Set(pages)].sort((a, b) => a - b);
	const parts: string[] = [];
	let i = 0;
	while (i < sorted.length) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
		parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]));
		i = j + 1;
	}
	return parts.join(", ");
}
