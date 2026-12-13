import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DocumentParseStatus, ParseJobState } from "../../core/index.ts";
import { resolveLibraryPath } from "./disk.ts";
import type { LibraryManager } from "./manager.ts";
import { getPageRenderCacheDir } from "./page-render.ts";

const ACTIVE_JOB_STATES = new Set<ParseJobState>([
	"queued_upload",
	"uploading",
	"queued_parse",
	"parsing",
	"downloading",
	"indexing",
]);

export class StorageConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StorageConflictError";
	}
}

export interface LibraryDocumentStorageItem {
	docId: string;
	title: string;
	parseStatus: DocumentParseStatus;
	originalBytes: number;
	parsedBytes: number;
	renderCacheBytes: number;
	originalAvailable: boolean;
}

export interface LibraryStorageStats {
	totals: {
		originals: number;
		parsed: number;
		temp: number;
		renderCache: number;
		database: number;
		total: number;
	};
	freeBytes: number | null;
	documents: LibraryDocumentStorageItem[];
}

async function walkDirSize(dirAbs: string): Promise<number> {
	if (!fs.existsSync(dirAbs)) return 0;
	let total = 0;
	const entries = await fsp.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const full = path.join(dirAbs, entry.name);
		const st = await fsp.lstat(full).catch(() => null);
		if (!st || st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			total += await walkDirSize(full);
		} else if (st.isFile()) {
			total += st.size;
		}
	}
	return total;
}

async function fileSizeIfExists(fileAbs: string): Promise<number> {
	const st = await fsp.lstat(fileAbs).catch(() => null);
	if (!st || st.isSymbolicLink() || !st.isFile()) return 0;
	return st.size;
}

export function hasActiveJobs(mgr: LibraryManager, docId?: string): boolean {
	const jobs = mgr.store.listJobs(docId ? { docId, limit: 50 } : { limit: 100 });
	return jobs.some((j) => ACTIVE_JOB_STATES.has(j.state));
}

export async function computeLibraryStorage(mgr: LibraryManager): Promise<LibraryStorageStats> {
	const originalsDir = path.join(mgr.rootDir, "originals");
	const parsedDir = path.join(mgr.rootDir, "parsed");
	const tempDir = path.join(mgr.rootDir, "tmp");
	const renderCacheDir = path.join(mgr.rootDir, "cache", "page-renders");

	const [originals, parsed, temp, renderCache, dbMain, dbJournal, dbWal, dbShm] = await Promise.all([
		walkDirSize(originalsDir),
		walkDirSize(parsedDir),
		walkDirSize(tempDir),
		walkDirSize(renderCacheDir),
		fileSizeIfExists(path.join(mgr.rootDir, "library.db")),
		fileSizeIfExists(path.join(mgr.rootDir, "library.db-journal")),
		fileSizeIfExists(path.join(mgr.rootDir, "library.db-wal")),
		fileSizeIfExists(path.join(mgr.rootDir, "library.db-shm")),
	]);

	const database = dbMain + dbJournal + dbWal + dbShm;
	const total = originals + parsed + temp + renderCache + database;

	let freeBytes: number | null = null;
	try {
		const stats = await fsp.statfs(mgr.rootDir);
		freeBytes = Number(stats.bavail) * Number(stats.bsize);
	} catch {
		freeBytes = null;
	}

	const docs = mgr.store.listDocuments();
	const documents = await Promise.all(
		docs.map(async (doc): Promise<LibraryDocumentStorageItem> => {
			const origAbs = resolveLibraryPath(mgr.rootDir, doc.originalRelPath);
			const originalAvailable = fs.existsSync(origAbs);
			const [originalBytes, parsedBytes, renderCacheBytes] = await Promise.all([
				originalAvailable ? fileSizeIfExists(origAbs) : Promise.resolve(0),
				walkDirSize(path.join(parsedDir, doc.id)),
				walkDirSize(getPageRenderCacheDir(mgr.rootDir, doc.id)),
			]);
			return {
				docId: doc.id,
				title: doc.title,
				parseStatus: doc.parseStatus,
				originalBytes,
				parsedBytes,
				renderCacheBytes,
				originalAvailable,
			};
		}),
	);

	documents.sort((a, b) => {
		const sa = a.originalBytes + a.parsedBytes + a.renderCacheBytes;
		const sb = b.originalBytes + b.parsedBytes + b.renderCacheBytes;
		return sb - sa;
	});

	return {
		totals: { originals, parsed, temp, renderCache, database, total },
		freeBytes,
		documents,
	};
}

export async function cleanupLibraryTemp(mgr: LibraryManager): Promise<number> {
	if (hasActiveJobs(mgr)) {
		throw new StorageConflictError("当前有正在进行的解析任务，请等待完成后再清理临时文件");
	}
	const tempDir = path.join(mgr.rootDir, "tmp");
	const renderCacheDir = path.join(mgr.rootDir, "cache", "page-renders");
	const renderBytes = await walkDirSize(renderCacheDir);

	// Keep the resumable work dirs of unfinished split jobs (their finished pieces cost parse quota);
	// everything else under tmp/ — including split dirs of completed or deleted jobs — is stale.
	const keepSplit = new Set<string>();
	for (const job of mgr.store.listJobs({ limit: 200 })) {
		if (job.state !== "completed") keepSplit.add(job.id);
	}
	let freedBytes = renderBytes;
	const splitRoot = path.join(tempDir, "split");
	for (const entry of await fsp.readdir(tempDir, { withFileTypes: true }).catch(() => [])) {
		const full = path.join(tempDir, entry.name);
		if (entry.name !== "split") {
			freedBytes += entry.isDirectory() ? await walkDirSize(full) : await fileSizeIfExists(full);
			await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
		}
	}
	for (const entry of await fsp.readdir(splitRoot).catch(() => [] as string[])) {
		if (keepSplit.has(entry)) continue;
		const full = path.join(splitRoot, entry);
		freedBytes += await walkDirSize(full);
		await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
	}
	await fsp.mkdir(tempDir, { recursive: true }).catch(() => {});
	await fsp.rm(renderCacheDir, { recursive: true, force: true }).catch(() => {});
	return freedBytes;
}

export async function clearDocumentParsedCache(mgr: LibraryManager, docId: string): Promise<number> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) throw new Error(`Document not found: ${docId}`);
	if (hasActiveJobs(mgr, docId)) {
		throw new StorageConflictError("该教材正在解析中，无法清理解析缓存");
	}
	const origAbs = resolveLibraryPath(mgr.rootDir, doc.originalRelPath);
	if (!fs.existsSync(origAbs)) {
		throw new StorageConflictError("原文件已被清理，若清理解析缓存会导致教材无内容");
	}

	const parsedDocDir = path.join(mgr.rootDir, "parsed", docId);
	const renderDocDir = getPageRenderCacheDir(mgr.rootDir, docId);
	const freedBytes = (await walkDirSize(parsedDocDir)) + (await walkDirSize(renderDocDir));

	await fsp.rm(parsedDocDir, { recursive: true, force: true }).catch(() => {});
	await fsp.rm(renderDocDir, { recursive: true, force: true }).catch(() => {});
	mgr.store.clearDocumentIndex(docId);
	return freedBytes;
}

export async function removeDocumentOriginal(mgr: LibraryManager, docId: string): Promise<number> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) throw new Error(`Document not found: ${docId}`);
	if (hasActiveJobs(mgr, docId)) {
		throw new StorageConflictError("该教材正在解析中，无法删除原文件");
	}
	if (doc.parseStatus !== "parsed") {
		throw new StorageConflictError("仅已解析完成的教材支持单独删除原文件");
	}
	const origAbs = resolveLibraryPath(mgr.rootDir, doc.originalRelPath);
	const renderDocDir = getPageRenderCacheDir(mgr.rootDir, docId);
	const freedBytes = (await fileSizeIfExists(origAbs)) + (await walkDirSize(renderDocDir));

	await fsp.rm(origAbs, { force: true }).catch(() => {});
	await fsp.rm(renderDocDir, { recursive: true, force: true }).catch(() => {});
	return freedBytes;
}
