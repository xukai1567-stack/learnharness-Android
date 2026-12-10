/**
 * Indexes parsed document outputs (MinerU ZIP extraction or Native extraction)
 * into structured chapters, pages, figures, and FTS5 entries in LibraryStore.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	extractMarkdownChapters,
	inferLibraryMimeType,
	type LibraryChapter,
	type LibraryFigure,
	type LibraryFigureKind,
	type LibraryPage,
} from "../../core/library/index.ts";

export interface IndexedDocumentPayload {
	markdownRelPath: string | null;
	contentListRelPath: string | null;
	pageCount: number;
	chapters: LibraryChapter[];
	pages: LibraryPage[];
	figures: LibraryFigure[];
}

interface RawContentItem {
	type?: string;
	text?: string;
	text_level?: number;
	img_path?: string;
	image_caption?: string[] | string;
	image_footnote?: string[] | string;
	table_caption?: string[] | string;
	table_footnote?: string[] | string;
	table_body?: string;
	page_idx?: number;
	bbox?: unknown;
}

async function walkFiles(dir: string, baseDir = dir): Promise<string[]> {
	const out: string[] = [];
	const entries = await fsp.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			out.push(...(await walkFiles(full, baseDir)));
		} else if (entry.isFile()) {
			out.push(path.relative(baseDir, full).replace(/\\/g, "/"));
		}
	}
	return out;
}

function joinCaption(raw: unknown): string {
	if (typeof raw === "string") return raw.trim();
	if (Array.isArray(raw)) return raw.filter(x => typeof x === "string").map(x => x.trim()).filter(Boolean).join(" ");
	return "";
}

function toBbox(raw: unknown): number[] | null {
	if (!Array.isArray(raw) || raw.length !== 4) return null;
	const nums = raw.map(Number);
	return nums.every(n => Number.isFinite(n)) ? nums : null;
}

function toPosixRel(rootDir: string, absPath: string): string {
	return path.relative(rootDir, absPath).replace(/\\/g, "/");
}

/**
 * Scan an extracted MinerU (or native) output directory and build structured
 * chapters, per-page text, and figures with PDF page linkage.
 */
export async function indexParsedDirectory(params: {
	libraryRoot: string;
	docId: string;
	parsedDirAbs: string;
}): Promise<IndexedDocumentPayload> {
	const { libraryRoot, docId, parsedDirAbs } = params;
	const relFiles = await walkFiles(parsedDirAbs);

	// Find primary Markdown file (prefer full.md, else largest .md file).
	const mdCandidates = relFiles.filter(f => /\.md$/i.test(f));
	let mdRelInParsed: string | null = mdCandidates.find(f => path.basename(f).toLowerCase() === "full.md") ?? null;
	if (!mdRelInParsed && mdCandidates.length > 0) {
		let bestSize = -1;
		for (const candidate of mdCandidates) {
			const st = await fsp.stat(path.join(parsedDirAbs, candidate));
			if (st.size > bestSize) {
				bestSize = st.size;
				mdRelInParsed = candidate;
			}
		}
	}

	// Find MinerU structured content_list JSON.
	const contentListRelInParsed = relFiles.find(f => /(?:^|\/).*content_list\.json$/i.test(f))
		?? relFiles.find(f => /(?:^|\/).*content_list_v2\.json$/i.test(f))
		?? null;

	const mdAbs = mdRelInParsed ? path.join(parsedDirAbs, mdRelInParsed) : null;
	const mdDirAbs = mdAbs ? path.dirname(mdAbs) : parsedDirAbs;
	const markdown = mdAbs ? await fsp.readFile(mdAbs, "utf8") : "";

	let rawItems: RawContentItem[] = [];
	if (contentListRelInParsed) {
		try {
			const rawJson = JSON.parse(await fsp.readFile(path.join(parsedDirAbs, contentListRelInParsed), "utf8")) as unknown;
			if (Array.isArray(rawJson)) {
				rawItems = rawJson.filter((x): x is RawContentItem => Boolean(x && typeof x === "object"));
			}
		} catch {
			rawItems = [];
		}
	}

	const pagesMap = new Map<number, { texts: string[]; hasImages: boolean; hasTables: boolean }>();
	const chapters: LibraryChapter[] = [];
	const figures: LibraryFigure[] = [];
	const seenFigureRelPaths = new Set<string>();

	const ensurePage = (pageNo: number) => {
		let entry = pagesMap.get(pageNo);
		if (!entry) {
			entry = { texts: [], hasImages: false, hasTables: false };
			pagesMap.set(pageNo, entry);
		}
		return entry;
	};

	const resolveExtractedAsset = (imgPathRaw: string): string | null => {
		const cleaned = imgPathRaw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
		if (!cleaned) return null;
		const candidates = [
			path.resolve(mdDirAbs, cleaned),
			path.resolve(parsedDirAbs, cleaned),
		];
		for (const cand of candidates) {
			if ((cand === parsedDirAbs || cand.startsWith(parsedDirAbs + path.sep)) && fs.existsSync(cand)) {
				return toPosixRel(libraryRoot, cand);
			}
		}
		return null;
	};

	// 1. Extract pages, headings, and figures from MinerU content_list.json when available.
	if (rawItems.length > 0) {
		let mdCursor = 0;
		for (const item of rawItems) {
			const pageNo = typeof item.page_idx === "number" && Number.isFinite(item.page_idx) && item.page_idx >= 0
				? Math.floor(item.page_idx) + 1
				: 1;
			const page = ensurePage(pageNo);
			const type = String(item.type ?? "text").toLowerCase();

			if (type === "text" || type === "equation" || type === "interline_equation") {
				const text = typeof item.text === "string" ? item.text.trim() : "";
				if (text) {
					page.texts.push(text);
					if (typeof item.text_level === "number" && item.text_level >= 1 && item.text_level <= 6) {
						const foundIdx = markdown ? markdown.indexOf(text, mdCursor) : -1;
						const charStart = foundIdx >= 0 ? foundIdx : mdCursor;
						if (foundIdx >= 0) mdCursor = foundIdx + text.length;
						chapters.push({
							id: `${docId}:ch:${chapters.length + 1}`,
							docId,
							idx: chapters.length,
							level: Math.min(6, Math.max(1, Math.floor(item.text_level))),
							title: text.replace(/^#+\s*/, "").slice(0, 240),
							pageStart: pageNo,
							pageEnd: null,
							charStart,
							charEnd: markdown.length,
						});
					}
				}
			} else if (type === "image" || type === "table") {
				if (type === "image") page.hasImages = true;
				if (type === "table") page.hasTables = true;
				const caption = type === "table"
					? [joinCaption(item.table_caption), joinCaption(item.table_footnote)].filter(Boolean).join(" — ")
					: [joinCaption(item.image_caption), joinCaption(item.image_footnote)].filter(Boolean).join(" — ");
				if (caption) page.texts.push(caption);
				if (typeof item.table_body === "string" && item.table_body.trim()) {
					page.texts.push(item.table_body.trim());
				}
				if (typeof item.img_path === "string" && item.img_path.trim()) {
					const libRel = resolveExtractedAsset(item.img_path);
					if (libRel && !seenFigureRelPaths.has(libRel)) {
						seenFigureRelPaths.add(libRel);
						const kind: LibraryFigureKind = type === "table" ? "table" : "image";
						figures.push({
							id: `${docId}:fig:${figures.length + 1}`,
							docId,
							pageNo,
							kind,
							caption,
							relPath: libRel,
							mimeType: inferLibraryMimeType(libRel),
							bbox: toBbox(item.bbox),
						});
					}
				}
			}
		}
	}

	// 2. Fallback / supplement chapters from Markdown headings if content_list had no headings.
	if (chapters.length === 0 && markdown) {
		chapters.push(...extractMarkdownChapters(docId, markdown));
	} else if (chapters.length > 0) {
		const maxPage = pagesMap.size > 0 ? Math.max(...pagesMap.keys()) : null;
		for (let i = 0; i < chapters.length; i++) {
			const cur = chapters[i]!;
			let nextSibling: LibraryChapter | undefined;
			for (let j = i + 1; j < chapters.length; j++) {
				if (chapters[j]!.level <= cur.level) {
					nextSibling = chapters[j];
					break;
				}
			}
			if (nextSibling) {
				cur.charEnd = nextSibling.charStart;
				cur.pageEnd = nextSibling.pageStart !== null
					? Math.max(cur.pageStart ?? 1, nextSibling.pageStart - 1)
					: maxPage;
			} else {
				cur.charEnd = markdown.length;
				cur.pageEnd = maxPage;
			}
		}
	}

	// 3. Index any extracted image files under images/ that weren't referenced in content_list.
	for (const rel of relFiles) {
		if (!/\.(?:png|jpe?g|webp|gif|svg)$/i.test(rel)) continue;
		const libRel = toPosixRel(libraryRoot, path.join(parsedDirAbs, rel));
		if (seenFigureRelPaths.has(libRel)) continue;
		seenFigureRelPaths.add(libRel);
		figures.push({
			id: `${docId}:fig:${figures.length + 1}`,
			docId,
			pageNo: null,
			kind: "image",
			caption: path.basename(rel),
			relPath: libRel,
			mimeType: inferLibraryMimeType(rel),
			bbox: null,
		});
	}

	// 4. Build final page list. If content_list had no pages, chunk Markdown into virtual pages (~4000 chars).
	const pages: LibraryPage[] = [];
	if (pagesMap.size > 0) {
		const sortedNos = [...pagesMap.keys()].sort((a, b) => a - b);
		for (const pageNo of sortedNos) {
			const p = pagesMap.get(pageNo)!;
			pages.push({
				docId,
				pageNo,
				textContent: p.texts.join("\n\n"),
				mdStart: 0,
				mdEnd: 0,
				hasImages: p.hasImages,
				hasTables: p.hasTables,
			});
		}
	} else if (markdown.trim()) {
		const PAGE_CHUNK = 4000;
		let pos = 0;
		let pageNo = 1;
		while (pos < markdown.length) {
			let end = Math.min(markdown.length, pos + PAGE_CHUNK);
			if (end < markdown.length) {
				const nl = markdown.lastIndexOf("\n\n", end);
				if (nl > pos + 1500) end = nl + 2;
			}
			const slice = markdown.slice(pos, end);
			pages.push({
				docId,
				pageNo,
				textContent: slice,
				mdStart: pos,
				mdEnd: end,
				hasImages: /!\[[^\]]*\]\([^)]+\)|<img\b/i.test(slice),
				hasTables: /<table\b|\n\|[-:\s|]+\|\n/i.test(slice),
			});
			pos = end;
			pageNo++;
		}
	}

	return {
		markdownRelPath: mdAbs ? toPosixRel(libraryRoot, mdAbs) : null,
		contentListRelPath: contentListRelInParsed ? toPosixRel(libraryRoot, path.join(parsedDirAbs, contentListRelInParsed)) : null,
		pageCount: pages.length,
		chapters,
		pages,
		figures,
	};
}
