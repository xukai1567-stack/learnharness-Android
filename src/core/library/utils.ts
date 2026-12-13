/**
 * Pure core helpers for the Course Library subsystem.
 * Browser-safe: zero Node.js or IO imports.
 */

import {
	MINERU_CLOUD_BASE_URL,
	type DocumentParseOptions,
	type LibraryChapter,
	type ParserProviderId,
} from "./types.ts";

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/**
 * Normalize a user-supplied base URL (strips trailing slashes, rejects non-http(s)
 * or embedded credentials). Returns empty string for empty input, throws on invalid.
 */
export function normalizeParserBaseUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new Error("Invalid parser server URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Parser server URL must use http:// or https://");
	}
	if (url.username || url.password) {
		throw new Error("Parser server URL must not contain embedded credentials");
	}
	return url.href.replace(/\/+$/, "");
}

/** True when parsing will transmit the user's file to an external/remote server. */
export function isRemoteParserProvider(provider: ParserProviderId): boolean {
	return provider === "mineru-cloud" || provider === "mineru-custom";
}

/** Resolve the human-visible target endpoint shown in privacy confirmation dialogs. */
export function resolveParserEndpoint(options: DocumentParseOptions): string | null {
	if (options.provider === "mineru-cloud") return MINERU_CLOUD_BASE_URL;
	if (options.provider === "mineru-custom") {
		return options.customBaseUrl ? normalizeParserBaseUrl(options.customBaseUrl) : null;
	}
	return null;
}

/**
 * Deterministic cache key combining file SHA-256 + effective parse parameters.
 * Changing OCR / formula / table / modelVersion / provider invalidates cache cleanly.
 */
export function computeDocumentCacheKey(sha256: string, options: DocumentParseOptions): string {
	const normalized = {
		sha256: sha256.toLowerCase(),
		provider: options.provider,
		modelVersion: options.modelVersion ?? "vlm",
		isOcr: Boolean(options.isOcr),
		enableFormula: options.enableFormula ?? true,
		enableTable: options.enableTable ?? true,
		language: (options.language ?? "ch").trim().toLowerCase(),
		customBaseUrl: options.provider === "mineru-custom" && options.customBaseUrl
			? normalizeParserBaseUrl(options.customBaseUrl)
			: "",
		customProtocol: options.provider === "mineru-custom" ? (options.customProtocol ?? "v4-compat") : "",
	};
	return JSON.stringify(normalized);
}

/**
 * Validate and normalize a ZIP entry or relative library path.
 * Supports Unicode (Chinese filenames, spaces, parentheses) while blocking:
 * - absolute paths (`/`, `\`, `C:`)
 * - path traversal (`..`, `.`)
 * - control characters / null bytes
 * - Windows reserved device names
 * - excessive depth or length
 */
export function validateSafeRelativePath(raw: string): string {
	if (!raw || raw.length > 512) throw new Error("Invalid relative path length");
	if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error("Control character in path");
	const unified = raw.replace(/\\/g, "/");
	if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
		throw new Error("Absolute path is not allowed");
	}
	const stripped = unified.replace(/\/+$/, "");
	if (!stripped) throw new Error("Empty relative path");
	const segments = stripped.split("/");
	if (segments.length > 24) throw new Error("Path nesting too deep");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") {
			throw new Error(`Unsafe path segment: ${seg || "(empty)"}`);
		}
		if (seg.length > 240 || seg.endsWith(".")) {
			throw new Error("Invalid path segment");
		}
		if (WINDOWS_RESERVED.test(seg)) {
			throw new Error(`Reserved filename segment: ${seg}`);
		}
	}
	return segments.join("/");
}

/** Sanitize a single filename (e.g. uploaded PDF with Chinese title) for safe storage. */
export function sanitizeFilename(raw: string, fallback = "document.pdf"): string {
	const base = raw.replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
	const cleaned = base
		.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
		.replace(/\.+$/, "")
		.trim();
	if (!cleaned || cleaned === "." || cleaned === ".." || WINDOWS_RESERVED.test(cleaned)) {
		return fallback;
	}
	return cleaned.length > 180 ? cleaned.slice(0, 180) : cleaned;
}

/** Sanitize a logical folder path inside a course (allows empty string for root). */
export function sanitizeFolderPath(raw: string | undefined | null): string {
	if (!raw) return "";
	const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!trimmed) return "";
	return validateSafeRelativePath(trimmed);
}

/**
 * Extract Markdown heading outline (`#` .. `######`) with exact character offsets.
 * Skips headings inside fenced code blocks.
 */
export function extractMarkdownChapters(docId: string, markdown: string): LibraryChapter[] {
	const chapters: LibraryChapter[] = [];
	const lines = markdown.split("\n");
	let offset = 0;
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (/^(?:```|~~~)/.test(trimmed)) {
			inFence = !inFence;
		} else if (!inFence) {
			const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
			if (match) {
				chapters.push({
					id: `${docId}:ch:${chapters.length + 1}`,
					docId,
					idx: chapters.length,
					level: match[1]!.length,
					title: match[2]!.trim(),
					pageStart: null,
					pageEnd: null,
					charStart: offset,
					charEnd: markdown.length,
				});
			}
		}
		offset += line.length + 1;
	}
	// Close each chapter's charEnd at the start of the next sibling-or-higher heading.
	for (let i = 0; i < chapters.length; i++) {
		const current = chapters[i]!;
		for (let j = i + 1; j < chapters.length; j++) {
			if (chapters[j]!.level <= current.level) {
				current.charEnd = chapters[j]!.charStart;
				break;
			}
		}
	}
	return chapters;
}

/**
 * Rewrite relative image links in MinerU Markdown (e.g. `![](images/abc.jpg)` or
 * `<img src="images/abc.jpg">`) to the authenticated document asset endpoint.
 */
export function rewriteLibraryMarkdownImages(markdown: string, docId: string): string {
	const encodeAsset = (relPath: string): string => {
		const cleaned = relPath.trim().replace(/^\.\//, "");
		if (!cleaned || /^(?:https?:|data:|\/api\/library\/)/i.test(cleaned)) return relPath;
		try {
			const safe = validateSafeRelativePath(cleaned);
			const encoded = safe.split("/").map(encodeURIComponent).join("/");
			return `/api/library/documents/${encodeURIComponent(docId)}/assets/${encoded}`;
		} catch {
			return relPath;
		}
	};
	return markdown
		.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, inner: string) => {
			const titleMatch = /^(.*?)(\s+"[^"]*")$/.exec(inner);
			const url = titleMatch ? titleMatch[1]! : inner;
			const title = titleMatch ? titleMatch[2]! : "";
			return `![${alt}](${encodeAsset(url)}${title})`;
		})
		.replace(/(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi, (_m, pre: string, url: string, post: string) => {
			return `${pre}${encodeAsset(url)}${post}`;
		});
}

/** Infer image/document MIME type from filename extension. */
export function inferLibraryMimeType(filename: string): string {
	const ext = filename.toLowerCase().split(".").pop() ?? "";
	switch (ext) {
		case "pdf": return "application/pdf";
		case "md": case "markdown": return "text/markdown";
		case "txt": return "text/plain";
		case "png": return "image/png";
		case "jpg": case "jpeg": return "image/jpeg";
		case "webp": return "image/webp";
		case "gif": return "image/gif";
		case "svg": return "image/svg+xml";
		case "zip": return "application/zip";
		case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
		case "html": case "htm": return "text/html";
		default: return "application/octet-stream";
	}
}

export type LearningPathProgressionState = "unstarted" | "learning" | "mastered";

/** Normalize Learning Paths progression strings into three canonical states. */
export function normalizeLearningPathProgression(s: string | undefined): LearningPathProgressionState {
	const v = (s ?? "").trim().toLowerCase();
	if (v === "mastered" || v === "completed" || v === "complete" || v === "done" || v === "passed" || v === "mastery") {
		return "mastered";
	}
	if (
		v === "in_progress"
		|| v === "in-progress"
		|| v === "learning"
		|| v === "started"
		|| v === "active"
		|| v === "review"
		|| v === "reviewing"
		|| v === "practicing"
		|| v === "practice"
	) {
		return "learning";
	}
	return "unstarted";
}

/** Extract the first integer page number from a Learning Paths anchor pages string (e.g. "12-15", "p.12"). */
export function parseLearningPathPages(pages?: string): number | null {
	if (!pages) return null;
	const m = /(\d+)/.exec(pages);
	if (!m) return null;
	const n = Number.parseInt(m[1]!, 10);
	return Number.isFinite(n) && n >= 1 ? n : null;
}

function normalizeAnchorText(s: string): string {
	return s.toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

/** Match a Learning Paths `sourceAnchor` to a document chapter ID. */
export function matchLearningPathAnchorToChapter(
	anchor: { chapter?: string; pages?: string },
	chapters: LibraryChapter[],
): string | null {
	if (chapters.length === 0) return null;

	if (anchor.chapter) {
		const needle = normalizeAnchorText(anchor.chapter);
		if (needle.length >= 2) {
			for (const ch of chapters) {
				if (normalizeAnchorText(ch.title) === needle) return ch.id;
			}
			let best: { id: string; len: number } | null = null;
			for (const ch of chapters) {
				const normTitle = normalizeAnchorText(ch.title);
				if (normTitle.length < 2) continue;
				if (normTitle.includes(needle) || needle.includes(normTitle)) {
					if (!best || normTitle.length > best.len) {
						best = { id: ch.id, len: normTitle.length };
					}
				}
			}
			if (best) return best.id;
		}
	}

	const page = parseLearningPathPages(anchor.pages);
	if (page !== null) {
		let fallback: LibraryChapter | null = null;
		let exactRange: LibraryChapter | null = null;
		for (const ch of chapters) {
			if (ch.pageStart !== null && ch.pageStart <= page) {
				fallback = ch;
				if (ch.pageEnd === null || ch.pageEnd >= page) {
					exactRange = ch;
				}
			}
		}
		return (exactRange ?? fallback)?.id ?? null;
	}

	return null;
}

/** Find the 0-based chapter index covering `pageNo` (last chapter with `pageStart <= pageNo`, else 0). */
export function findChapterIndexForPage(chapters: LibraryChapter[], pageNo: number): number {
	if (chapters.length === 0) return 0;
	let bestIdx = 0;
	for (let i = 0; i < chapters.length; i++) {
		const ch = chapters[i]!;
		if (ch.pageStart !== null && ch.pageStart <= pageNo) {
			bestIdx = i;
		}
	}
	return bestIdx;
}

export interface CurriculumBundleMetadata {
	docId?: string;
	logicalUri?: string;
	originalFilename?: string;
	sha256?: string;
	title?: string;
}

/** Parse canonical source metadata from a Learning Path Source Bundle Markdown header. */
export function parseCurriculumBundleMetadata(markdown: string): CurriculumBundleMetadata {
	const head = markdown.slice(0, 4096);
	const out: CurriculumBundleMetadata = {};
	const titleMatch = /^#\s+Learning Path Source Bundle:\s*(.+)$/m.exec(head);
	if (titleMatch?.[1]?.trim()) out.title = titleMatch[1].trim();
	const docIdMatch = /^\s*-\s+\*\*Document ID\*\*:\s*`?([^`\r\n]+)`?/m.exec(head);
	if (docIdMatch?.[1]?.trim()) out.docId = docIdMatch[1].trim();
	const uriMatch = /^\s*-\s+\*\*Logical URI\*\*:\s*`?([^`\r\n]+)`?/m.exec(head);
	if (uriMatch?.[1]?.trim()) out.logicalUri = uriMatch[1].trim();
	const origMatch = /^\s*-\s+\*\*Original Filename\*\*:\s*(.+)$/m.exec(head);
	if (origMatch?.[1]?.trim()) out.originalFilename = origMatch[1].trim();
	const shaMatch = /^\s*-\s+\*\*SHA-256\*\*:\s*`?([a-fA-F0-9]{16,128})`?/m.exec(head);
	if (shaMatch?.[1]?.trim()) out.sha256 = shaMatch[1].trim().toLowerCase();
	return out;
}

/** Normalize a textbook title / filename / anchor reference for fuzzy matching across old bundles. */
export function normalizeLibrarySourceKey(s: string): string {
	return s
		.toLowerCase()
		.replace(/\(\s*doc[_-][a-z0-9]+\s*\)/gi, "")
		.replace(/(?:-learning-path-source\.md|\.lhdoc\.zip|\.pdf|\.md|\.txt|\.zip)$/i, "")
		.replace(/[\s\p{P}]+/gu, "");
}

export interface ParsedFormattedSourceAnchor {
	reference: string;
	chapter?: string;
	section?: string;
	pages?: string;
	pageNo: number | null;
}

/**
 * Parse Learning Paths' `formatSourceAnchor` string:
 * `"<reference> — chapter <ch>, section <sec>, pages <p>"` or bare `"<reference>"`.
 */
export function parseFormattedSourceAnchor(text: string): ParsedFormattedSourceAnchor {
	const trimmed = text.trim();
	const dashIdx = trimmed.indexOf(" — ");
	if (dashIdx < 0) {
		const pageMatch = /(?:^|[\s,，(（])(?:pages?|p\.?|第)\s*(\d+)/i.exec(trimmed);
		const pageNo = pageMatch ? Number.parseInt(pageMatch[1]!, 10) : null;
		return {
			reference: trimmed,
			pageNo: pageNo && Number.isFinite(pageNo) && pageNo >= 1 ? pageNo : null,
		};
	}
	const reference = trimmed.slice(0, dashIdx).trim();
	const rest = trimmed.slice(dashIdx + 3).trim();
	let chapter: string | undefined;
	let section: string | undefined;
	let pages: string | undefined;
	for (const part of rest.split(",").map((p) => p.trim()).filter(Boolean)) {
		if (/^chapter\s+/i.test(part)) chapter = part.replace(/^chapter\s+/i, "").trim();
		else if (/^section\s+/i.test(part)) section = part.replace(/^section\s+/i, "").trim();
		else if (/^pages?\s+/i.test(part)) pages = part.replace(/^pages?\s+/i, "").trim();
	}
	return {
		reference,
		chapter,
		section,
		pages,
		pageNo: parseLearningPathPages(pages),
	};
}

export interface LibraryDocMatchCandidate {
	id: string;
	title: string;
	originalFilename: string;
	originalDocId?: string | null;
	importedFromZip?: string | null;
}

/** Match a Learning Paths node/path anchor to a document in Course Library. */
export function matchLibraryDocumentForAnchor(
	input: { reference?: string; pathTitle?: string; pathDocId?: string | null },
	docs: ReadonlyArray<LibraryDocMatchCandidate>,
): { id: string; title: string } | null {
	if (docs.length === 0) return null;
	const ref = (input.reference ?? "").trim();
	const refLower = ref.toLowerCase();

	// 1. Explicit docId or originalDocId in reference
	if (refLower) {
		for (const doc of docs) {
			if (refLower.includes(doc.id.toLowerCase())) {
				return { id: doc.id, title: doc.title };
			}
			if (doc.originalDocId && refLower.includes(doc.originalDocId.toLowerCase())) {
				return { id: doc.id, title: doc.title };
			}
		}
	}

	// 2. Auto-resolved docId from path's sourceSpine / uploaded bundle metadata
	if (input.pathDocId) {
		const found = docs.find((d) => d.id === input.pathDocId || d.originalDocId === input.pathDocId);
		if (found) return { id: found.id, title: found.title };
	}

	// 3. Normalized title / originalFilename / importedFromZip match
	const refNorm = normalizeLibrarySourceKey(ref);
	const titleNorm = normalizeLibrarySourceKey(input.pathTitle ?? "");
	for (const needle of [refNorm, titleNorm]) {
		if (needle.length < 2) continue;
		for (const doc of docs) {
			const keys = [
				normalizeLibrarySourceKey(doc.title),
				normalizeLibrarySourceKey(doc.originalFilename),
				doc.importedFromZip ? normalizeLibrarySourceKey(doc.importedFromZip) : "",
			].filter((k) => k.length >= 2);
			if (keys.some((k) => k === needle || needle.includes(k) || k.includes(needle))) {
				return { id: doc.id, title: doc.title };
			}
		}
	}

	return null;
}
