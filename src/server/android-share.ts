import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type { DocumentParseOptions } from "../core/index.ts";
import { getLibraryManager } from "./library/manager.ts";
import { readLibraryParserSettings } from "./library/settings.ts";

export type AndroidShareKind = "pdf" | "images" | "text";

export interface AndroidShareFileEntry {
	name: string;
	mimeType: string;
	size: number;
	relPath: string;
}

export interface AndroidShareBatch {
	id: string;
	kind: AndroidShareKind;
	createdAt: string;
	text?: string;
	files: AndroidShareFileEntry[];
}

export interface ResolvedAndroidShareFile {
	absPath: string;
	name: string;
	mimeType: string;
	size: number;
}

const SHARE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const VALID_KINDS = new Set<AndroidShareKind>(["pdf", "images", "text"]);

export function isValidAndroidShareId(shareId: string): boolean {
	return typeof shareId === "string" && SHARE_ID_RE.test(shareId);
}

function resolveShareBatchDir(shareId: string, dataDir: string = PATHS.data): string | null {
	if (!isValidAndroidShareId(shareId)) return null;
	const inboxRoot = path.resolve(dataDir, "shared-inbox");
	const batchDir = path.resolve(inboxRoot, shareId);
	if (!batchDir.startsWith(inboxRoot + path.sep)) return null;
	return batchDir;
}

function resolveInsideBatchDir(batchDir: string, relPath: string): string | null {
	if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0")) return null;
	if (path.isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\")) return null;
	const normalizedBatch = path.resolve(batchDir);
	const candidate = path.resolve(normalizedBatch, relPath);
	if (!candidate.startsWith(normalizedBatch + path.sep)) return null;
	if (!fs.existsSync(candidate)) return null;
	try {
		const realBatch = fs.realpathSync(normalizedBatch);
		const realCandidate = fs.realpathSync(candidate);
		if (!realCandidate.startsWith(realBatch + path.sep)) return null;
		const stat = fs.statSync(realCandidate);
		if (!stat.isFile()) return null;
		return realCandidate;
	} catch {
		return null;
	}
}

function sanitizeFileEntry(raw: unknown): AndroidShareFileEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.name !== "string" || !rec.name.trim()) return null;
	if (typeof rec.relPath !== "string" || !rec.relPath.trim()) return null;
	const mimeType = typeof rec.mimeType === "string" && rec.mimeType.trim()
		? rec.mimeType.trim()
		: "application/octet-stream";
	const size = typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0
		? Math.floor(rec.size)
		: 0;
	return {
		name: rec.name.trim(),
		mimeType,
		size,
		relPath: rec.relPath,
	};
}

export function readAndroidShareBatch(
	shareId: string,
	dataDir: string = PATHS.data,
): AndroidShareBatch | null {
	const batchDir = resolveShareBatchDir(shareId, dataDir);
	if (!batchDir) return null;
	const manifestPath = path.join(batchDir, "share.json");
	if (!fs.existsSync(manifestPath)) return null;

	try {
		const rawText = fs.readFileSync(manifestPath, "utf8");
		const parsed: unknown = JSON.parse(rawText);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const rec = parsed as Record<string, unknown>;
		const kind = rec.kind as AndroidShareKind;
		if (typeof kind !== "string" || !VALID_KINDS.has(kind)) return null;
		const createdAt = typeof rec.createdAt === "string" && rec.createdAt.trim()
			? rec.createdAt.trim()
			: new Date().toISOString();
		const text = typeof rec.text === "string" ? rec.text : undefined;
		const rawFiles = Array.isArray(rec.files) ? rec.files : [];
		const files: AndroidShareFileEntry[] = [];
		for (const item of rawFiles) {
			const entry = sanitizeFileEntry(item);
			if (entry) files.push(entry);
		}
		return {
			id: shareId,
			kind,
			createdAt,
			...(text !== undefined ? { text } : {}),
			files,
		};
	} catch {
		return null;
	}
}

export function resolveAndroidShareFile(
	shareId: string,
	index: number,
	dataDir: string = PATHS.data,
): ResolvedAndroidShareFile | null {
	if (!Number.isInteger(index) || index < 0) return null;
	const batchDir = resolveShareBatchDir(shareId, dataDir);
	if (!batchDir) return null;
	const batch = readAndroidShareBatch(shareId, dataDir);
	if (!batch) return null;
	const entry = batch.files[index];
	if (!entry) return null;

	const absPath = resolveInsideBatchDir(batchDir, entry.relPath);
	if (!absPath) return null;

	try {
		const stat = fs.statSync(absPath);
		if (!stat.isFile()) return null;
		return {
			absPath,
			name: entry.name,
			mimeType: entry.mimeType || "application/octet-stream",
			size: stat.size,
		};
	} catch {
		return null;
	}
}

export function deleteAndroidShareBatch(
	shareId: string,
	dataDir: string = PATHS.data,
): boolean {
	const batchDir = resolveShareBatchDir(shareId, dataDir);
	if (!batchDir) return false;
	if (!fs.existsSync(batchDir)) return false;
	fs.rmSync(batchDir, { recursive: true, force: true });
	return true;
}

export async function importSharedPdfsToLibrary(
	shareId: string,
	options: { courseId?: string | null; startParse?: boolean; dataDir?: string } = {},
): Promise<{ docIds: string[]; firstDocId: string | null }> {
	const batch = readAndroidShareBatch(shareId, options.dataDir);
	if (!batch) {
		throw new Error("Share batch not found");
	}
	if (batch.files.length === 0) {
		throw new Error("No shared files found in batch");
	}

	const mgr = getLibraryManager();
	const courseId = typeof options.courseId === "string" && options.courseId.trim() && options.courseId !== "__unfiled__"
		? options.courseId.trim()
		: null;

	const defaults = options.startParse ? readLibraryParserSettings(mgr.rootDir) : null;
	const parseOptions: DocumentParseOptions | null = defaults
		? {
			provider: defaults.defaultProvider,
			modelVersion: defaults.modelVersion,
			isOcr: defaults.isOcr,
			enableFormula: defaults.enableFormula,
			enableTable: defaults.enableTable,
			language: defaults.language,
			customBaseUrl: defaults.customBaseUrl,
			customProtocol: defaults.customProtocol,
			splitMaxPages: defaults.splitMaxPages,
			splitConcurrency: defaults.splitConcurrency,
		}
		: null;

	const docIds: string[] = [];
	for (let i = 0; i < batch.files.length; i++) {
		const resolved = resolveAndroidShareFile(shareId, i, options.dataDir);
		if (!resolved) continue;
		const { document } = await mgr.importFileFromPath({
			sourcePath: resolved.absPath,
			originalFilename: resolved.name,
			courseId,
			sourceMeta: { origin: "upload" },
		});
		docIds.push(document.id);

		if (options.startParse && parseOptions) {
			try {
				await mgr.enqueueParse({
					docId: document.id,
					options: parseOptions,
					userConsented: true,
				});
			} catch {
				// Document is already imported; user can configure or trigger parsing from the Library page.
			}
		}
	}

	if (docIds.length === 0) {
		throw new Error("No valid shared files could be imported");
	}

	deleteAndroidShareBatch(shareId, options.dataDir);
	return { docIds, firstDocId: docIds[0] ?? null };
}
