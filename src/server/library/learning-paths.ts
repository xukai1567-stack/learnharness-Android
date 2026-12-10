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
	normalizeLearningPathProgression,
	type LearningPathProgressionState,
	type LibraryChapter,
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
	chapterId: string | null;
}

export interface LearningPathLinkSummary {
	pluginInstalled: boolean;
	totalPaths: number;
	linkedNodes: LinkedLearningPathNode[];
}

/**
 * Inspect `plugins/learning-path/data` using the read-only Companion API v1
 * store layout (schemaVersion === 1). Fails safely to empty if absent or upgraded.
 */
export function findLinkedLearningPathNodes(
	doc: { id: string; title: string; originalFilename: string },
	dataDir = PATHS.data,
	chapters: LibraryChapter[] = [],
): LearningPathLinkSummary {
	const lpDataDir = path.join(dataDir, "plugins", "learning-path", "data");
	if (!fs.existsSync(lpDataDir)) {
		return { pluginInstalled: false, totalPaths: 0, linkedNodes: [] };
	}

	const pathsDir = path.join(lpDataDir, "paths");
	const candidates: string[] = [];
	if (fs.existsSync(pathsDir)) {
		for (const entry of fs.readdirSync(pathsDir)) {
			if (entry.endsWith(".json")) candidates.push(path.join(pathsDir, entry));
		}
	}

	const needles = [doc.id, doc.title, doc.originalFilename]
		.map(s => s.trim().toLowerCase())
		.filter(Boolean);

	const linkedNodes: LinkedLearningPathNode[] = [];
	let totalPaths = 0;

	for (const file of candidates) {
		try {
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
			if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) continue;
			const pathId = typeof raw.id === "string" ? raw.id : path.basename(file, ".json");
			const pathTitle = typeof raw.title === "string" ? raw.title : pathId;
			totalPaths++;

			const nodes: Record<string, unknown>[] = [];
			if (Array.isArray(raw.nodes)) {
				nodes.push(...raw.nodes.filter((n): n is Record<string, unknown> => Boolean(n && typeof n === "object")));
			}
			if (Array.isArray(raw.modules)) {
				for (const mod of raw.modules) {
					if (mod && typeof mod === "object" && Array.isArray((mod as Record<string, unknown>).nodes)) {
						nodes.push(
							...((mod as Record<string, unknown>).nodes as unknown[]).filter(
								(n): n is Record<string, unknown> => Boolean(n && typeof n === "object"),
							),
						);
					}
				}
			}

			for (const node of nodes) {
				const anchor = node.sourceAnchor && typeof node.sourceAnchor === "object"
					? (node.sourceAnchor as Record<string, unknown>)
					: null;
				const ref = typeof anchor?.reference === "string" ? anchor.reference.toLowerCase() : "";
				if (!ref || !needles.some(n => ref.includes(n))) continue;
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
					chapterId: matchLearningPathAnchorToChapter({ chapter, pages }, chapters),
				});
			}
		} catch {
			// Skip unreadable or non-v1 records without crashing.
		}
	}

	return { pluginInstalled: true, totalPaths, linkedNodes };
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
