/**
 * Read-only Learning Paths community plugin integration (Companion API v1)
 * + Architect Curriculum Source Bundle generator.
 *
 * Strictly read-only: NEVER writes to or mutates `plugins/learning-path/data`.
 */

import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../../config.ts";
import {
	matchLearningPathAnchorToChapter,
	matchLibraryDocumentForAnchor,
	normalizeLearningPathProgression,
	normalizeLibrarySourceKey,
	parseCurriculumBundleMetadata,
	parseLearningPathPages,
	type CurriculumBundleMetadata,
	type LearningPathProgressionState,
	type LibraryChapter,
	type LibraryDocMatchCandidate,
} from "../../core/index.ts";
import type { LibraryManager } from "./manager.ts";

export interface LinkedLearningPathNode {
	pathId: string;
	pathTitle: string;
	nodeId: string;
	nodeTitle: string;
	nodeType: string;
	progression: string;
	progressionState: LearningPathProgressionState;
	chapter?: string;
	pages?: string;
	pageNo: number | null;
	chapterId: string | null;
}

export interface LearningPathLinkSummary {
	pluginInstalled: boolean;
	totalPaths: number;
	linkedNodes: LinkedLearningPathNode[];
}

export interface LearningPathBridgeIndex {
	pluginInstalled: boolean;
	documents: LibraryDocMatchCandidate[];
	/** Maps pathId and pathTitle to matched library docId (for old paths without docId in node anchors). */
	pathDocs: Record<string, string>;
}

const SAFE_SOURCE_ID = /^[A-Za-z0-9_-]{4,128}$/;

function readRawJsonSafe(filePath: string): Record<string, unknown> | null {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Load all v1 LearningPath records from `paths/*.json` (PathRecordFile or bare) and legacy `learning-paths.json`. */
function loadLearningPathRecords(lpDataDir: string): Array<{ fileId: string; record: Record<string, unknown> }> {
	const out: Array<{ fileId: string; record: Record<string, unknown> }> = [];
	const seenIds = new Set<string>();

	const pathsDir = path.join(lpDataDir, "paths");
	if (fs.existsSync(pathsDir)) {
		for (const entry of fs.readdirSync(pathsDir)) {
			if (!entry.endsWith(".json")) continue;
			const raw = readRawJsonSafe(path.join(pathsDir, entry));
			if (!raw) continue;
			if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) continue;
			// Learning Paths v1 stores `PathRecordFile { schemaVersion: 1, revision, path: LearningPath }`.
			const unwrapped = raw.path && typeof raw.path === "object" && !Array.isArray(raw.path)
				? (raw.path as Record<string, unknown>)
				: raw;
			const pathId = typeof unwrapped.id === "string" ? unwrapped.id : path.basename(entry, ".json");
			if (seenIds.has(pathId)) continue;
			seenIds.add(pathId);
			out.push({ fileId: pathId, record: unwrapped });
		}
	}

	const legacyFile = path.join(lpDataDir, "learning-paths.json");
	if (fs.existsSync(legacyFile)) {
		const legacy = readRawJsonSafe(legacyFile);
		if (legacy && (legacy.schemaVersion === undefined || legacy.schemaVersion === 1) && Array.isArray(legacy.paths)) {
			for (const item of legacy.paths) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const rec = item as Record<string, unknown>;
				const pathId = typeof rec.id === "string" ? rec.id : "";
				if (!pathId || seenIds.has(pathId)) continue;
				seenIds.add(pathId);
				out.push({ fileId: pathId, record: rec });
			}
		}
	}

	return out;
}

function collectNodes(pathRecord: Record<string, unknown>): Record<string, unknown>[] {
	const nodes: Record<string, unknown>[] = [];
	if (Array.isArray(pathRecord.nodes)) {
		nodes.push(...pathRecord.nodes.filter((n): n is Record<string, unknown> => Boolean(n && typeof n === "object")));
	}
	if (Array.isArray(pathRecord.modules)) {
		for (const mod of pathRecord.modules) {
			if (mod && typeof mod === "object" && Array.isArray((mod as Record<string, unknown>).nodes)) {
				nodes.push(
					...((mod as Record<string, unknown>).nodes as unknown[]).filter(
						(n): n is Record<string, unknown> => Boolean(n && typeof n === "object"),
					),
				);
			}
		}
	}
	return nodes;
}

function readUploadedSourceMetadata(lpDataDir: string, sourceId: string): CurriculumBundleMetadata | null {
	if (!SAFE_SOURCE_ID.test(sourceId)) return null;
	const sourceFile = path.join(lpDataDir, "sources", `${sourceId}.md`);
	try {
		const st = fs.lstatSync(sourceFile);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		const fd = fs.openSync(sourceFile, "r");
		try {
			const buf = Buffer.alloc(Math.min(4096, st.size));
			const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
			return parseCurriculumBundleMetadata(buf.subarray(0, bytesRead).toString("utf8"));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return null;
	}
}

function extractPathSourceHints(
	lpDataDir: string,
	pathRecord: Record<string, unknown>,
): {
	bundleMetas: CurriculumBundleMetadata[];
	sourceNames: string[];
} {
	const bundleMetas: CurriculumBundleMetadata[] = [];
	const sourceNames: string[] = [];
	const spine = pathRecord.sourceSpine && typeof pathRecord.sourceSpine === "object"
		? (pathRecord.sourceSpine as Record<string, unknown>)
		: null;
	if (!spine) return { bundleMetas, sourceNames };

	for (const key of ["sources", "supplements"] as const) {
		const list = spine[key];
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.name === "string" && rec.name.trim()) sourceNames.push(rec.name.trim());
			if (typeof rec.sourceId === "string" && rec.sourceId.trim()) {
				const meta = readUploadedSourceMetadata(lpDataDir, rec.sourceId.trim());
				if (meta) bundleMetas.push(meta);
			}
		}
	}

	if (Array.isArray(spine.references)) {
		for (const item of spine.references) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.title === "string" && rec.title.trim()) sourceNames.push(rec.title.trim());
			if (typeof rec.citation === "string" && rec.citation.trim()) sourceNames.push(rec.citation.trim());
		}
	}

	return { bundleMetas, sourceNames };
}

function pathMatchesDoc(
	lpDataDir: string,
	pathRecord: Record<string, unknown>,
	doc: {
		id: string;
		title: string;
		originalFilename: string;
		sha256?: string;
		sourceMeta?: { originalDocId?: string; importedFromZip?: string };
	},
): boolean {
	const { bundleMetas, sourceNames } = extractPathSourceHints(lpDataDir, pathRecord);
	const docIds = [doc.id, doc.sourceMeta?.originalDocId].filter((x): x is string => Boolean(x?.trim()));
	const sha = doc.sha256?.trim().toLowerCase();

	for (const meta of bundleMetas) {
		if (meta.docId && docIds.includes(meta.docId)) return true;
		if (sha && meta.sha256 && meta.sha256 === sha) return true;
		if (meta.originalFilename && normalizeLibrarySourceKey(meta.originalFilename) === normalizeLibrarySourceKey(doc.originalFilename)) {
			return true;
		}
		if (meta.title && normalizeLibrarySourceKey(meta.title) === normalizeLibrarySourceKey(doc.title)) {
			return true;
		}
	}

	const docKeys = [
		normalizeLibrarySourceKey(doc.title),
		normalizeLibrarySourceKey(doc.originalFilename),
		doc.sourceMeta?.importedFromZip ? normalizeLibrarySourceKey(doc.sourceMeta.importedFromZip) : "",
	].filter((k) => k.length >= 2);

	for (const name of sourceNames) {
		const lower = name.toLowerCase();
		if (docIds.some((id) => lower.includes(id.toLowerCase()))) return true;
		const norm = normalizeLibrarySourceKey(name);
		if (norm.length >= 2 && docKeys.some((k) => k === norm || norm.includes(k) || k.includes(norm))) {
			return true;
		}
	}

	return false;
}

/**
 * Inspect `plugins/learning-path/data` using the read-only Companion API v1
 * store layout (schemaVersion === 1). Fails safely to empty if absent or upgraded.
 */
export function findLinkedLearningPathNodes(
	doc: {
		id: string;
		title: string;
		originalFilename: string;
		sha256?: string;
		sourceMeta?: { originalDocId?: string; importedFromZip?: string };
	},
	dataDir = PATHS.data,
	chapters: LibraryChapter[] = [],
): LearningPathLinkSummary {
	const lpDataDir = path.join(dataDir, "plugins", "learning-path", "data");
	if (!fs.existsSync(lpDataDir)) {
		return { pluginInstalled: false, totalPaths: 0, linkedNodes: [] };
	}

	const needles = [doc.id, doc.sourceMeta?.originalDocId, doc.title, doc.originalFilename]
		.map((s) => (s ?? "").trim().toLowerCase())
		.filter(Boolean);
	const docNormKeys = [
		normalizeLibrarySourceKey(doc.title),
		normalizeLibrarySourceKey(doc.originalFilename),
		doc.sourceMeta?.importedFromZip ? normalizeLibrarySourceKey(doc.sourceMeta.importedFromZip) : "",
	].filter((k) => k.length >= 2);

	const records = loadLearningPathRecords(lpDataDir);
	const linkedNodes: LinkedLearningPathNode[] = [];

	for (const { fileId, record } of records) {
		const pathId = typeof record.id === "string" ? record.id : fileId;
		const pathTitle = typeof record.title === "string" ? record.title : pathId;
		const pathOwnedByDoc = pathMatchesDoc(lpDataDir, record, doc);

		for (const node of collectNodes(record)) {
			const anchor = node.sourceAnchor && typeof node.sourceAnchor === "object"
				? (node.sourceAnchor as Record<string, unknown>)
				: null;
			const refRaw = typeof anchor?.reference === "string" ? anchor.reference : "";
			const refLower = refRaw.toLowerCase();
			const refNorm = normalizeLibrarySourceKey(refRaw);

			const directMatch = Boolean(refLower) && (
				needles.some((n) => refLower.includes(n))
				|| (refNorm.length >= 2 && docNormKeys.some((k) => k === refNorm || refNorm.includes(k) || k.includes(refNorm)))
			);
			const explicitlyOtherDoc = Boolean(/doc[_-][a-z0-9]{6,}/i.exec(refRaw))
				&& !needles.some((n) => refLower.includes(n));

			if (!directMatch && !(pathOwnedByDoc && !explicitlyOtherDoc)) continue;

			const progression = typeof node.progression === "string" ? node.progression : "unstarted";
			const chapter = typeof anchor?.chapter === "string" ? anchor.chapter : undefined;
			const pages = typeof anchor?.pages === "string" ? anchor.pages : undefined;
			linkedNodes.push({
				pathId,
				pathTitle,
				nodeId: typeof node.id === "string" ? node.id : "",
				nodeTitle: typeof node.title === "string" ? node.title : "",
				nodeType: typeof node.type === "string" ? node.type : "concept",
				progression,
				progressionState: normalizeLearningPathProgression(progression),
				chapter,
				pages,
				pageNo: parseLearningPathPages(pages),
				chapterId: matchLearningPathAnchorToChapter({ chapter, pages }, chapters),
			});
		}
	}

	return { pluginInstalled: true, totalPaths: records.length, linkedNodes };
}

/**
 * Build a read-only index mapping Learning Paths (`pathId` & `pathTitle`) and
 * library documents so the Learning Paths UI can jump back to the exact textbook page.
 */
export function buildLearningPathBridgeIndex(
	mgr: LibraryManager,
	dataDir = PATHS.data,
): LearningPathBridgeIndex {
	const docs = mgr.store.listDocuments();
	const candidates: LibraryDocMatchCandidate[] = docs.map((d) => ({
		id: d.id,
		title: d.title,
		originalFilename: d.originalFilename,
		originalDocId: d.sourceMeta?.originalDocId ?? null,
		importedFromZip: d.sourceMeta?.importedFromZip ?? null,
	}));

	const lpDataDir = path.join(dataDir, "plugins", "learning-path", "data");
	if (!fs.existsSync(lpDataDir)) {
		return { pluginInstalled: false, documents: candidates, pathDocs: {} };
	}

	const pathDocs: Record<string, string> = {};
	for (const { fileId, record } of loadLearningPathRecords(lpDataDir)) {
		const pathId = typeof record.id === "string" ? record.id : fileId;
		const pathTitle = typeof record.title === "string" ? record.title : pathId;
		const matched = docs.find((d) => pathMatchesDoc(lpDataDir, record, d))
			?? matchLibraryDocumentForAnchor({ pathTitle }, candidates);
		if (matched) {
			pathDocs[pathId] = matched.id;
			pathDocs[pathTitle] = matched.id;
		}
	}

	return { pluginInstalled: true, documents: candidates, pathDocs };
}

/**
 * Generate a structured Markdown Curriculum Source Bundle ready for Learning Paths'
 * Path Architect or a LearnHarness Teach planning session.
 */
export function buildArchitectCurriculumBundle(mgr: LibraryManager, docId: string): string {
	const doc = mgr.store.getDocument(docId);
	if (!doc) throw new Error(`Document not found: ${docId}`);
	const chapters = mgr.store.listChapters(docId);
	const figures = mgr.store.listFigures(docId);

	const lines: string[] = [
		`# Learning Path Source Bundle: ${doc.title}`,
		"",
		"## Canonical Source Metadata",
		`- **Document ID**: \`${doc.id}\``,
		`- **Logical URI**: \`lh-doc://${doc.id}\``,
		`- **Original Filename**: ${doc.originalFilename}`,
		`- **SHA-256**: \`${doc.sha256}\``,
		`- **Pages**: ${doc.pageCount || "Unknown"}`,
		`- **Parse Status**: ${doc.parseStatus} (${doc.activeProvider ?? "none"})`,
		"",
		"## Instructions for Path Architect / Teaching Agent",
		"- Anchor every knowledge node with `sourceAnchor.reference` containing `" + doc.title + " (" + doc.id + ")`.",
		"- Cite exact `chapter`, `pages`, and `figureId` values from the index below.",
		"- During child teaching/practice sessions, use `read_section`, `read_page` (with `visualFallback=true` for complex chemical structures/spectra/diagrams), and `read_figure` on demand.",
		"",
		`## Chapter Outline (${chapters.length})`,
	];

	if (chapters.length === 0) {
		lines.push("- *(No chapters indexed yet — parse the document first.)*");
	} else {
		for (const ch of chapters) {
			const indent = "  ".repeat(Math.max(0, ch.level - 1));
			const pageSpan = ch.pageStart !== null
				? ` — P.${ch.pageStart}${ch.pageEnd && ch.pageEnd !== ch.pageStart ? `–${ch.pageEnd}` : ""}`
				: "";
			lines.push(`${indent}- **${ch.title}**${pageSpan} (\`${ch.id}\`)`);
		}
	}

	lines.push("", `## Key Figures & Tables (${figures.length})`);
	if (figures.length === 0) {
		lines.push("- *(No extracted figures indexed.)*");
	} else {
		for (const fig of figures.slice(0, 80)) {
			const pageTag = fig.pageNo !== null ? `PDF P.${fig.pageNo}` : "Page N/A";
			lines.push(`- \`${fig.id}\` [${fig.kind}, ${pageTag}]: ${fig.caption || fig.relPath}`);
		}
		if (figures.length > 80) {
			lines.push(`- *… and ${figures.length - 80} more figures available via \`get_document_outline\` / \`read_page\`.*`);
		}
	}

	return lines.join("\n") + "\n";
}

export function buildArchitectAutoPlanPrompt(
	doc: { id: string; title: string },
	sourceId: string,
	sourceName: string,
): string {
	return [
		`请立即使用 read_uploaded_source_chunk 工具读取已导入的教材大纲包「${sourceName}」${sourceId ? `（sourceId: ${sourceId}）` : ""}，然后直接调用 save_learning_path 工具为《${doc.title}》生成并保存一条完整、可立即开始学习的 Learning Path。`,
		`不要停下来反问确认，请直接完成读取并调用 save_learning_path 保存第一版完整路径（后续我再按需微调）。`,
		`请务必在每个知识节点的 sourceAnchor.reference 中保留「${doc.title} (${doc.id})」，并准确填写对应章节（chapter）与页码（pages）。`,
	].join("\n");
}
