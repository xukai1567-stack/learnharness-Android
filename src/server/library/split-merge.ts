/**
 * Merge per-piece MinerU outputs of one split textbook back into a single
 * parsed directory that looks exactly like a normal single-file MinerU result:
 *
 *   <dest>/full.md            merged Markdown, images rewritten to images/cNNN_*
 *   <dest>/content_list.json  merged structured JSON, GLOBAL 0-based page_idx
 *   <dest>/images/*           every image, collision-free
 *   <dest>/merge_report.json  coverage, auto-merged joins and items needing review
 *
 * Source piece directories are only read/copied, never mutated, so a failed
 * merge can be retried without re-downloading or re-spending parse quota.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	chunkImageName,
	collectMarkdownImageRefs,
	decideBoundary,
	formatPageRanges,
	isExternalRef,
	normalizeImageRef,
	reviewMarker,
	rewriteMarkdownImageRefs,
	shiftContentList,
	type ContentItem,
	type MergeChunkReport,
	type MergeReport,
	type MergeReviewItem,
	type SplitRange,
} from "../../core/library/index.ts";

export class ChunkIncompleteError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ChunkIncompleteError";
	}
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|svg|bmp)$/i;

async function walk(dir: string, base = dir): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) out.push(...(await walk(full, base)));
		else if (entry.isFile()) out.push(path.relative(base, full).replace(/\\/g, "/"));
	}
	return out;
}

export interface ChunkOutputLayout {
	root: string;
	mdRel: string | null;
	contentListRel: string | null;
	files: string[];
}

export async function locateChunkOutput(root: string): Promise<ChunkOutputLayout> {
	const files = await fs.promises.access(root).then(() => walk(root), () => [] as string[]);
	const mds = files.filter((f) => /\.md$/i.test(f));
	let mdRel = mds.find((f) => path.basename(f).toLowerCase() === "full.md") ?? null;
	if (!mdRel && mds.length) {
		let best = -1;
		for (const cand of mds) {
			const size = (await fsp.stat(path.join(root, cand))).size;
			if (size > best) { best = size; mdRel = cand; }
		}
	}
	const contentListRel = files.find((f) => /(?:^|\/)[^/]*content_list\.json$/i.test(f) && !/content_list_v2\.json$/i.test(f))
		?? files.find((f) => /(?:^|\/)[^/]*content_list_v2\.json$/i.test(f))
		?? null;
	return { root, mdRel, contentListRel, files };
}

async function readContentList(layout: ChunkOutputLayout): Promise<ContentItem[] | null> {
	if (!layout.contentListRel) return null;
	try {
		const raw = JSON.parse(await fsp.readFile(path.join(layout.root, layout.contentListRel), "utf8")) as unknown;
		return Array.isArray(raw) ? raw.filter((x): x is ContentItem => Boolean(x) && typeof x === "object" && !Array.isArray(x)) : null;
	} catch {
		return null;
	}
}

export interface ChunkValidation {
	items: number;
	pagesWithContent: number;
	hasContentList: boolean;
	markdownChars: number;
}

/**
 * Cheap, local completeness check run right after a piece is extracted.
 * A piece with no markdown, or with no content at all, is NOT a success.
 */
export async function validateChunkOutput(root: string, range: SplitRange): Promise<ChunkValidation> {
	const layout = await locateChunkOutput(root);
	if (!layout.mdRel) throw new ChunkIncompleteError(`分片 ${range.startPage}-${range.endPage} 的解析结果缺少 Markdown`);
	const md = await fsp.readFile(path.join(root, layout.mdRel), "utf8");
	const items = await readContentList(layout);
	const shifted = items ? shiftContentList(items, range) : null;
	const pagesWithContent = shifted ? shifted.pagesWithContent.size : 0;
	if (!md.trim() && (!items || items.length === 0)) {
		throw new ChunkIncompleteError(`分片 ${range.startPage}-${range.endPage} 的解析结果为空`);
	}
	if (items && items.length > 0 && pagesWithContent === 0) {
		throw new ChunkIncompleteError(`分片 ${range.startPage}-${range.endPage} 的结构化结果没有任何有效页码`);
	}
	return { items: items?.length ?? 0, pagesWithContent, hasContentList: items !== null, markdownChars: md.length };
}

export interface MergeInputChunk {
	range: SplitRange;
	outDir: string;
}

function ensureWithin(root: string, abs: string): boolean {
	return abs === root || abs.startsWith(root + path.sep);
}

export async function mergeChunkOutputs(params: {
	chunks: readonly MergeInputChunk[];
	destDir: string;
	totalPages: number;
	signal?: AbortSignal;
}): Promise<MergeReport> {
	const { chunks, destDir, totalPages, signal } = params;
	await fsp.rm(destDir, { recursive: true, force: true });
	await fsp.mkdir(path.join(destDir, "images"), { recursive: true });

	const mergedItems: ContentItem[] = [];
	const allPagesWithContent = new Set<number>();
	const autoMerged: MergeReviewItem[] = [];
	const needsReview: MergeReviewItem[] = [];
	const chunkReports: MergeChunkReport[] = [];
	const unresolvedRefs: string[] = [];
	let totalImages = 0;
	let renamedImages = 0;

	const mdOut = fs.createWriteStream(path.join(destDir, "full.md"));
	const writeMd = (text: string) => new Promise<void>((resolve, reject) => {
		if (!text) { resolve(); return; }
		mdOut.write(text, (err) => (err ? reject(err) : resolve()));
	});

	let prevMd: string | null = null;
	let prevRange: SplitRange | null = null;

	try {
		for (const chunk of chunks) {
			signal?.throwIfAborted();
			const layout = await locateChunkOutput(chunk.outDir);
			if (!layout.mdRel) throw new ChunkIncompleteError(`分片 ${chunk.range.startPage}-${chunk.range.endPage} 缺少 Markdown，无法合并`);
			const mdAbs = path.join(chunk.outDir, layout.mdRel);
			const mdDir = path.dirname(mdAbs);

			// 1. Copy every image under a collision-free name and remember old → new.
			const lookup = new Map<string, string>();
			const usedImageRelPaths = new Set<string>();
			let chunkImages = 0;
			for (const rel of layout.files) {
				if (!IMAGE_EXT.test(rel)) continue;
				const abs = path.join(chunk.outDir, rel);
				if (!ensureWithin(chunk.outDir, path.resolve(abs))) continue;
				const baseName = chunkImageName(chunk.range.index, path.basename(rel));
				let newRel = `images/${baseName}`;
				if (usedImageRelPaths.has(newRel)) {
					const parsed = path.parse(baseName);
					let n = 2;
					while (usedImageRelPaths.has(`images/${parsed.name}_${n}${parsed.ext}`)) n++;
					newRel = `images/${parsed.name}_${n}${parsed.ext}`;
				}
				usedImageRelPaths.add(newRel);
				await fsp.copyFile(abs, path.join(destDir, newRel));
				chunkImages++;
				const relToMd = path.relative(mdDir, abs).replace(/\\/g, "/");
				lookup.set(normalizeImageRef(relToMd), newRel);
				lookup.set(normalizeImageRef(rel), newRel);
			}
			totalImages += chunkImages;
			const resolveRef = (ref: string): string | null => {
				const key = normalizeImageRef(ref);
				return lookup.get(key) ?? lookup.get(key.replace(/^\/+/, "")) ?? null;
			};

			// 2. Markdown with rewritten image references.
			const rawMd = await fsp.readFile(mdAbs, "utf8");
			const rewritten = rewriteMarkdownImageRefs(rawMd, resolveRef);
			renamedImages += rewritten.rewritten;
			for (const u of rewritten.unresolved) unresolvedRefs.push(`第 ${chunk.range.startPage}-${chunk.range.endPage} 页分片: ${u}`);

			// 3. Structured content with GLOBAL page indexes + rewritten image paths.
			const items = await readContentList(layout);
			let clamped = 0;
			let pagesWithContent = 0;
			if (items) {
				const shifted = shiftContentList(items, chunk.range);
				clamped = shifted.clamped;
				pagesWithContent = shifted.pagesWithContent.size;
				for (const p of shifted.pagesWithContent) allPagesWithContent.add(p);
				for (const item of shifted.items) {
					if (typeof item.img_path === "string" && item.img_path.trim()) {
						const mapped = resolveRef(item.img_path);
						if (mapped) item.img_path = mapped;
						else if (!isExternalRef(item.img_path)) unresolvedRefs.push(`第 ${chunk.range.startPage}-${chunk.range.endPage} 页分片 content_list: ${item.img_path}`);
					}
					if (typeof item.table_body === "string" && /<img\b/i.test(item.table_body)) {
						item.table_body = rewriteMarkdownImageRefs(item.table_body, resolveRef).markdown;
					}
					mergedItems.push(item);
				}
				if (clamped > 0) {
					needsReview.push({
						kind: "invalid-page-index",
						fromPage: chunk.range.startPage,
						toPage: chunk.range.endPage,
						detail: `${clamped} 个结构化条目缺少或含有越界页码，已归入所在分片的边界页，页码待核验`,
					});
				}
				if (items.length > 0 && pagesWithContent / chunk.range.pageCount < 0.5) {
					needsReview.push({
						kind: "low-page-coverage",
						fromPage: chunk.range.startPage,
						toPage: chunk.range.endPage,
						detail: `该分片仅 ${pagesWithContent}/${chunk.range.pageCount} 页产生了内容，可能存在漏解析的页面`,
					});
				}
			} else {
				needsReview.push({
					kind: "no-structured-content",
					fromPage: chunk.range.startPage,
					toPage: chunk.range.endPage,
					detail: "该分片没有结构化 content_list，无法确认页码映射",
				});
			}

			// 4. Stitch Markdown, handling paragraphs/tables split across the boundary.
			let current = rewritten.markdown;
			if (prevMd !== null && prevRange) {
				const decision = decideBoundary(prevMd, current);
				if (decision.action === "merged") {
					await writeMd(prevMd.trimEnd() + decision.separator);
					current = current.trimStart();
					autoMerged.push({ kind: decision.kind ?? "paragraph-continuation", fromPage: prevRange.endPage, toPage: chunk.range.startPage, detail: decision.detail ?? "" });
					prevMd = null;
				} else {
					await writeMd(prevMd.trimEnd() + "\n\n");
					if (decision.action === "review") {
						const kind = decision.kind ?? "boundary";
						await writeMd(`${reviewMarker(kind, prevRange.endPage, chunk.range.startPage)}\n\n`);
						needsReview.push({ kind, fromPage: prevRange.endPage, toPage: chunk.range.startPage, detail: decision.detail ?? "" });
					}
					prevMd = null;
				}
			}
			prevMd = current;
			prevRange = chunk.range;

			chunkReports.push({
				index: chunk.range.index,
				startPage: chunk.range.startPage,
				endPage: chunk.range.endPage,
				pageCount: chunk.range.pageCount,
				items: items?.length ?? 0,
				pagesWithContent,
				clampedItems: clamped,
				imageCount: chunkImages,
			});
		}
		if (prevMd !== null) await writeMd(prevMd.trimEnd() + "\n");
	} finally {
		await new Promise<void>((resolve) => mdOut.end(() => resolve()));
	}

	await fsp.writeFile(path.join(destDir, "content_list.json"), JSON.stringify(mergedItems), "utf8");

	// 5. Integrity checks on the merged result (image refs must exist on disk).
	const mergedMd = await fsp.readFile(path.join(destDir, "full.md"), "utf8");
	const missingOnDisk: string[] = [];
	for (const ref of collectMarkdownImageRefs(mergedMd)) {
		const abs = path.resolve(destDir, normalizeImageRef(ref));
		if (!ensureWithin(path.resolve(destDir), abs) || !fs.existsSync(abs)) missingOnDisk.push(ref);
	}
	for (const ref of missingOnDisk) unresolvedRefs.push(`合并结果中缺失: ${ref}`);

	const emptyPages: number[] = [];
	for (let p = 0; p < totalPages; p++) if (!allPagesWithContent.has(p)) emptyPages.push(p + 1);

	// A few blank pages (covers, separators) are normal; only flag a suspicious share of them.
	if (emptyPages.length > Math.max(3, Math.ceil(totalPages * 0.03))) {
		needsReview.push({
			kind: "empty-pages",
			fromPage: emptyPages[0]!,
			toPage: emptyPages[emptyPages.length - 1]!,
			detail: `${emptyPages.length} 页没有解析出内容（可能是空白页或漏解析）：第 ${formatPageRanges(emptyPages.slice(0, 200))}${emptyPages.length > 200 ? " 等" : ""} 页`,
		});
	}
	if (unresolvedRefs.length > 0) {
		needsReview.push({
			kind: "unresolved-images",
			fromPage: 1,
			toPage: totalPages,
			detail: `${unresolvedRefs.length} 处图片引用无法解析到文件`,
		});
	}

	const report: MergeReport = {
		version: 1,
		status: needsReview.length > 0 ? "needs_review" : "complete",
		totalPages,
		chunkCount: chunks.length,
		chunks: chunkReports,
		emptyPages,
		pagesWithContent: allPagesWithContent.size,
		autoMerged,
		needsReview,
		images: { total: totalImages, renamed: renamedImages, unresolvedRefs: unresolvedRefs.slice(0, 100) },
		generatedAt: new Date().toISOString(),
	};
	await fsp.writeFile(path.join(destDir, "merge_report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
	return report;
}
