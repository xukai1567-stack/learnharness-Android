import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { LhDocBundleManifest } from "./bundle.ts";
import { indexParsedDirectory } from "./indexer.ts";

export const LAN_CHUNK_SIZE = 1024 * 1024; // 1 MiB

export type TransferFileKind = "original" | "parsed" | "image";

export interface TransferFileEntry {
	kind: TransferFileKind;
	relativePath: string;
	sizeBytes: number;
	sha256: string;
}

export interface FrozenTransferManifest {
	transferId: string;
	docId: string;
	docSha256: string;
	title: string;
	courseSyncId?: string | null;
	originalFilename: string;
	mimeType: string;
	frozenAt: string;
	files: TransferFileEntry[];
}

export interface MissingTransferPlan {
	docId: string;
	docSha256: string;
	excludedOrDeleted: boolean;
	reason?: string;
	filesToTransfer: TransferFileEntry[];
	missingOriginalBytes: number;
	missingParsedBytes: number;
	missingBytes: number;
	onlyImagesMissing: boolean;
}

export interface ResumeState {
	transferId: string;
	docId: string;
	verifiedChunks: Record<string, number[]>;
}

export function validateTransferPath(relPath: string): string {
	if (!relPath || typeof relPath !== "string") {
		throw new Error("Invalid transfer path: empty");
	}
	if (relPath.includes("\0")) {
		throw new Error(`Invalid transfer path (NUL byte): ${relPath}`);
	}
	const normalized = relPath.replace(/\\/g, "/");
	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
		throw new Error(`Path traversal rejected (absolute path): ${relPath}`);
	}
	const segments = normalized.split("/");
	for (const seg of segments) {
		if (!seg || seg === "." || seg === "..") {
			throw new Error(`Path traversal rejected: ${relPath}`);
		}
	}
	return segments.join("/");
}

export function sha256Buffer(buf: Buffer): string {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		const stream = fs.createReadStream(filePath, { highWaterMark: LAN_CHUNK_SIZE });
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

export async function checkDiskSpace(targetDir: string, requiredBytes: number): Promise<void> {
	if (requiredBytes <= 0) return;
	await fsp.mkdir(targetDir, { recursive: true });
	const stats = await fsp.statfs(targetDir);
	const availableBytes = Number(stats.bavail) * Number(stats.bsize);
	if (availableBytes < requiredBytes) {
		throw new Error(
			`Insufficient disk space: required ${requiredBytes} bytes, available ${availableBytes} bytes`,
		);
	}
}

export function freezeTransferManifest(
	manifest: Pick<LhDocBundleManifest, "docId" | "sha256" | "title" | "courseSyncId" | "originalFilename" | "mimeType">,
	files: TransferFileEntry[],
	transferId = crypto.randomUUID(),
): FrozenTransferManifest {
	return {
		transferId,
		docId: manifest.docId,
		docSha256: manifest.sha256,
		title: manifest.title,
		courseSyncId: manifest.courseSyncId ?? null,
		originalFilename: manifest.originalFilename,
		mimeType: manifest.mimeType,
		frozenAt: new Date().toISOString(),
		files: files.map((f) => ({
			...f,
			relativePath: validateTransferPath(f.relativePath),
		})),
	};
}

export async function computeMissingTransferPlan(opts: {
	manifest: FrozenTransferManifest;
	localDocDir: string;
	localExcludedDocIds?: Set<string>;
	deletedDocTombstones?: Set<string>;
}): Promise<MissingTransferPlan> {
	const { manifest, localDocDir, localExcludedDocIds, deletedDocTombstones } = opts;
	if (localExcludedDocIds?.has(manifest.docId) || localExcludedDocIds?.has(manifest.docSha256)) {
		return {
			docId: manifest.docId,
			docSha256: manifest.docSha256,
			excludedOrDeleted: true,
			reason: "Document is in local_excluded_docs",
			filesToTransfer: [],
			missingOriginalBytes: 0,
			missingParsedBytes: 0,
			missingBytes: 0,
			onlyImagesMissing: false,
		};
	}
	if (deletedDocTombstones?.has(manifest.docId) || deletedDocTombstones?.has(manifest.docSha256)) {
		return {
			docId: manifest.docId,
			docSha256: manifest.docSha256,
			excludedOrDeleted: true,
			reason: "Document is in deleted_doc_tombstones",
			filesToTransfer: [],
			missingOriginalBytes: 0,
			missingParsedBytes: 0,
			missingBytes: 0,
			onlyImagesMissing: false,
		};
	}

	const filesToTransfer: TransferFileEntry[] = [];
	let missingOriginalBytes = 0;
	let missingParsedBytes = 0;

	for (const entry of manifest.files) {
		const safeRel = validateTransferPath(entry.relativePath);
		const localPath = path.join(localDocDir, safeRel);
		let matches = false;
		try {
			const st = await fsp.lstat(localPath);
			if (st.isFile() && !st.isSymbolicLink() && st.size === entry.sizeBytes) {
				const localHash = await sha256File(localPath);
				if (localHash === entry.sha256) {
					matches = true;
				}
			}
		} catch {
			matches = false;
		}
		if (!matches) {
			filesToTransfer.push(entry);
			if (entry.kind === "original") {
				missingOriginalBytes += entry.sizeBytes;
			} else {
				missingParsedBytes += entry.sizeBytes;
			}
		}
	}

	const onlyImagesMissing =
		filesToTransfer.length > 0 && filesToTransfer.every((f) => f.kind === "image");

	return {
		docId: manifest.docId,
		docSha256: manifest.docSha256,
		excludedOrDeleted: false,
		filesToTransfer,
		missingOriginalBytes,
		missingParsedBytes,
		missingBytes: missingOriginalBytes + missingParsedBytes,
		onlyImagesMissing,
	};
}

export async function* streamFileChunks(
	filePath: string,
	chunkSize = LAN_CHUNK_SIZE,
): AsyncGenerator<{ chunkIndex: number; data: Buffer; sha256: string }> {
	const handle = await fsp.open(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(chunkSize);
		let chunkIndex = 0;
		while (true) {
			const { bytesRead } = await handle.read(buf, 0, chunkSize, chunkIndex * chunkSize);
			if (bytesRead === 0) break;
			const slice = buf.subarray(0, bytesRead);
			const data = Buffer.from(slice);
			yield {
				chunkIndex,
				data,
				sha256: sha256Buffer(data),
			};
			chunkIndex++;
		}
	} finally {
		await handle.close();
	}
}

export class LanStreamReceiver {
	readonly stagingDir: string;
	private readonly resumeFile: string;
	private resumeState: ResumeState;

	constructor(stagingRoot: string, transferId: string, docId: string) {
		const safeId = validateTransferPath(transferId);
		this.stagingDir = path.join(stagingRoot, safeId);
		this.resumeFile = path.join(this.stagingDir, ".resume.json");
		this.resumeState = {
			transferId: safeId,
			docId,
			verifiedChunks: {},
		};
	}

	async init(requiredBytes: number, targetDir: string): Promise<void> {
		await checkDiskSpace(targetDir, requiredBytes);
		await fsp.mkdir(this.stagingDir, { recursive: true });
		try {
			const raw = await fsp.readFile(this.resumeFile, "utf8");
			const parsed = JSON.parse(raw) as ResumeState;
			if (parsed.transferId === this.resumeState.transferId) {
				this.resumeState = parsed;
			}
		} catch {
			// Fresh transfer
		}
	}

	isChunkVerified(relativePath: string, chunkIndex: number): boolean {
		const safeRel = validateTransferPath(relativePath);
		const list = this.resumeState.verifiedChunks[safeRel];
		return Array.isArray(list) && list.includes(chunkIndex);
	}

	getVerifiedChunks(relativePath: string): number[] {
		const safeRel = validateTransferPath(relativePath);
		return [...(this.resumeState.verifiedChunks[safeRel] ?? [])];
	}

	async writeChunk(
		relativePath: string,
		chunkIndex: number,
		data: Buffer,
		expectedChunkSha256: string,
		chunkSize = LAN_CHUNK_SIZE,
	): Promise<void> {
		const safeRel = validateTransferPath(relativePath);
		const actualSha = sha256Buffer(data);
		if (actualSha !== expectedChunkSha256) {
			throw new Error(
				`Corrupted chunk ${chunkIndex} for ${safeRel}: expected ${expectedChunkSha256}, got ${actualSha}`,
			);
		}
		const dest = path.join(this.stagingDir, safeRel);
		await fsp.mkdir(path.dirname(dest), { recursive: true });
		const st = await fsp.lstat(dest).catch(() => null);
		if (st?.isSymbolicLink()) {
			throw new Error(`Symlink rejected in staging: ${safeRel}`);
		}
		const handle = await fsp.open(dest, st ? "r+" : "w+");
		try {
			await handle.write(data, 0, data.length, chunkIndex * chunkSize);
		} finally {
			await handle.close();
		}
		const list = this.resumeState.verifiedChunks[safeRel] ?? [];
		if (!list.includes(chunkIndex)) {
			list.push(chunkIndex);
			this.resumeState.verifiedChunks[safeRel] = list;
		}
		await fsp.writeFile(this.resumeFile, JSON.stringify(this.resumeState), "utf8");
	}

	async finalizeFile(
		relativePath: string,
		expectedSize: number,
		expectedFileSha256: string,
	): Promise<void> {
		const safeRel = validateTransferPath(relativePath);
		const dest = path.join(this.stagingDir, safeRel);
		const st = await fsp.lstat(dest);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new Error(`Invalid staged file type: ${safeRel}`);
		}
		if (st.size !== expectedSize) {
			throw new Error(`Size mismatch for ${safeRel}: expected ${expectedSize}, got ${st.size}`);
		}
		const actualHash = await sha256File(dest);
		if (actualHash !== expectedFileSha256) {
			throw new Error(
				`Whole-file SHA-256 mismatch for ${safeRel}: expected ${expectedFileSha256}, got ${actualHash}`,
			);
		}
	}

	async commit(
		targetDir: string,
		opts?: { parsedSubdir?: string; docId?: string },
	): Promise<void> {
		await fsp.mkdir(targetDir, { recursive: true });
		const filesToMove: string[] = [];
		const walk = async (dir: string, relBase: string) => {
			const entries = await fsp.readdir(dir, { withFileTypes: true });
			for (const entry of entries) {
				if (entry.name === ".resume.json") continue;
				const full = path.join(dir, entry.name);
				const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
				const st = await fsp.lstat(full);
				if (st.isSymbolicLink()) {
					throw new Error(`Symlink rejected during commit: ${rel}`);
				}
				if (st.isDirectory()) {
					await walk(full, rel);
				} else if (st.isFile()) {
					filesToMove.push(rel);
				}
			}
		};
		await walk(this.stagingDir, "");

		for (const rel of filesToMove) {
			const src = path.join(this.stagingDir, rel);
			const dst = path.join(targetDir, rel);
			await fsp.mkdir(path.dirname(dst), { recursive: true });
			const tmpDst = `${dst}.lan-tmp-${this.resumeState.transferId}`;
			await fsp.copyFile(src, tmpDst);
			await fsp.rename(tmpDst, dst);
		}

		if (opts?.parsedSubdir && opts?.docId) {
			const parsedAbs = path.join(targetDir, opts.parsedSubdir);
			if (fs.existsSync(parsedAbs)) {
				indexParsedDirectory({
					libraryRoot: targetDir,
					docId: opts.docId,
					parsedDirAbs: parsedAbs,
				});
			}
		}

		await this.abort();
	}

	async abort(): Promise<void> {
		await fsp.rm(this.stagingDir, { recursive: true, force: true });
	}
}

export interface LanTransferProgress {
	transferId: string;
	docId: string;
	status: "pending" | "running" | "completed" | "failed";
	totalFiles: number;
	completedFiles: number;
	totalBytes: number;
	transferredBytes: number;
	speedBytesPerSec: number;
	currentFile: string | null;
	error: string | null;
	startedAt: string;
	updatedAt: string;
}

const lanTransferProgressMap = new Map<string, LanTransferProgress>();

export function getLanTransferProgress(transferId: string): LanTransferProgress | null {
	return lanTransferProgressMap.get(transferId) ?? null;
}

function inferTransferFileKind(relPath: string): TransferFileKind {
	const lower = relPath.toLowerCase();
	if (lower.startsWith("images/") || /\.(png|jpe?g|webp|gif|svg)$/i.test(lower)) {
		return "image";
	}
	if (!relPath.includes("/") && /\.(pdf|epub|docx?|pptx?|txt|md)$/i.test(lower)) {
		return "original";
	}
	return "parsed";
}

export async function buildDocTransferManifest(
	docDir: string,
	docId: string,
	courseSyncId?: string | null,
): Promise<FrozenTransferManifest> {
	const files: TransferFileEntry[] = [];

	async function walk(currentDir: string, prefix: string): Promise<void> {
		const entries = await fsp.readdir(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith(".lan_staging_") || entry.name.includes(".lan-tmp-")) {
				continue;
			}
			const fullPath = path.join(currentDir, entry.name);
			const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				await walk(fullPath, relPath);
			} else if (entry.isFile()) {
				const stat = await fsp.stat(fullPath);
				const sha256 = await sha256File(fullPath);
				files.push({
					relativePath: validateTransferPath(relPath),
					sizeBytes: stat.size,
					sha256,
					kind: inferTransferFileKind(relPath),
				});
			}
		}
	}

	if (fs.existsSync(docDir)) {
		await walk(docDir, "");
	}
	return freezeTransferManifest(
		{
			docId,
			title: docId,
			courseSyncId: courseSyncId ?? null,
			sha256: files[0]?.sha256 ?? "",
			originalFilename: files[0]?.relativePath ?? `${docId}.pdf`,
			mimeType: "application/pdf",
		},
		files,
	);
}

export async function readDocTransferChunk(
	docDir: string,
	relPath: string,
	offset: number,
	length: number,
): Promise<{ data: Buffer; totalBytes: number; offset: number; length: number }> {
	const safeRel = validateTransferPath(relPath);
	const absPath = path.join(docDir, safeRel);
	const stat = await fsp.stat(absPath);
	const safeOffset = Math.max(0, Math.min(offset, stat.size));
	const safeLength = Math.max(0, Math.min(length, stat.size - safeOffset, LAN_CHUNK_SIZE));
	if (safeLength === 0) {
		return { data: Buffer.alloc(0), totalBytes: stat.size, offset: safeOffset, length: 0 };
	}
	const handle = await fsp.open(absPath, "r");
	try {
		const buf = Buffer.allocUnsafe(safeLength);
		const { bytesRead } = await handle.read(buf, 0, safeLength, safeOffset);
		return {
			data: bytesRead === safeLength ? buf : buf.subarray(0, bytesRead),
			totalBytes: stat.size,
			offset: safeOffset,
			length: bytesRead,
		};
	} finally {
		await handle.close();
	}
}

export async function executeLanTransfer(opts: {
	transferId: string;
	manifest: FrozenTransferManifest;
	localDocDir: string;
	downloadFile: (req: {
		docId: string;
		relPath: string;
		targetPath: string;
		expectedSha256: string;
		onProgress?: (deltaBytes: number) => void;
	}) => Promise<{ ok: boolean; bytesWritten: number; sha256?: string; error?: string }>;
	localExcludedDocIds?: Set<string>;
	deletedDocTombstones?: Set<string>;
	parsedSubdir?: string;
}): Promise<{ progress: LanTransferProgress; plan: MissingTransferPlan }> {
	const startedMs = Date.now();
	const now = new Date(startedMs).toISOString();
	const plan = await computeMissingTransferPlan({
		manifest: opts.manifest,
		localDocDir: opts.localDocDir,
		localExcludedDocIds: opts.localExcludedDocIds,
		deletedDocTombstones: opts.deletedDocTombstones,
	});

	const progress: LanTransferProgress = {
		transferId: opts.transferId,
		docId: opts.manifest.docId,
		status: "running",
		totalFiles: plan.filesToTransfer.length,
		completedFiles: 0,
		totalBytes: plan.missingBytes,
		transferredBytes: 0,
		speedBytesPerSec: 0,
		currentFile: null,
		error: null,
		startedAt: now,
		updatedAt: now,
	};
	lanTransferProgressMap.set(opts.transferId, progress);

	if (plan.filesToTransfer.length === 0) {
		progress.status = "completed";
		progress.updatedAt = new Date().toISOString();
		return { progress, plan };
	}

	const stagingDir = path.join(opts.localDocDir, `.lan_staging_${opts.transferId}`);
	await fsp.mkdir(stagingDir, { recursive: true });

	try {
		for (const entry of plan.filesToTransfer) {
			const safeRel = validateTransferPath(entry.relativePath);
			progress.currentFile = safeRel;
			progress.updatedAt = new Date().toISOString();

			const stagedPath = path.join(stagingDir, safeRel);
			await fsp.mkdir(path.dirname(stagedPath), { recursive: true });

			let fileReportedBytes = 0;
			const updateSpeed = () => {
				const elapsedSec = Math.max(0.001, (Date.now() - startedMs) / 1000);
				progress.speedBytesPerSec = Math.round(progress.transferredBytes / elapsedSec);
				progress.updatedAt = new Date().toISOString();
			};

			const res = await opts.downloadFile({
				docId: opts.manifest.docId,
				relPath: safeRel,
				targetPath: stagedPath,
				expectedSha256: entry.sha256,
				onProgress: (deltaBytes: number) => {
					const delta = Math.max(0, deltaBytes);
					fileReportedBytes += delta;
					progress.transferredBytes += delta;
					updateSpeed();
				},
			});
			if (!res.ok) {
				throw new Error(res.error || `Failed to download ${safeRel}`);
			}
			const actualSha = await sha256File(stagedPath);
			if (actualSha !== entry.sha256) {
				throw new Error(`SHA-256 mismatch for ${safeRel}: expected ${entry.sha256}, got ${actualSha}`);
			}

			progress.completedFiles += 1;
			if (fileReportedBytes < entry.sizeBytes) {
				progress.transferredBytes += entry.sizeBytes - fileReportedBytes;
			}
			updateSpeed();
		}

		for (const entry of plan.filesToTransfer) {
			const safeRel = validateTransferPath(entry.relativePath);
			const stagedPath = path.join(stagingDir, safeRel);
			const dstPath = path.join(opts.localDocDir, safeRel);
			await fsp.mkdir(path.dirname(dstPath), { recursive: true });
			const tmpDst = `${dstPath}.lan-tmp-${opts.transferId}`;
			await fsp.copyFile(stagedPath, tmpDst);
			await fsp.rename(tmpDst, dstPath);
		}

		if (opts.parsedSubdir) {
			const parsedAbs = path.join(opts.localDocDir, opts.parsedSubdir);
			if (fs.existsSync(parsedAbs)) {
				indexParsedDirectory({
					libraryRoot: opts.localDocDir,
					docId: opts.manifest.docId,
					parsedDirAbs: parsedAbs,
				});
			}
		}

		progress.currentFile = null;
		progress.status = "completed";
		progress.updatedAt = new Date().toISOString();
		return { progress, plan };
	} catch (err) {
		progress.status = "failed";
		progress.error = err instanceof Error ? err.message : String(err);
		progress.updatedAt = new Date().toISOString();
		throw err;
	} finally {
		await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
	}
}

// ─── LibraryManager-backed LAN Transfer ───────────────────────────────────────

export interface LibraryManagerLike {
	rootDir: string;
	store: {
		getDocument(docId: string): {
			id: string;
			title: string;
			sha256: string;
			originalPath?: string | null;
			mimeType: string;
			parsedPath?: string | null;
			courseId?: string | null;
		} | null;
		getDocumentBySha256?(sha256: string): { id: string } | null;
		upsertDocument?(input: {
			id: string;
			title: string;
			sha256: string;
			originalPath: string;
			mimeType: string;
			parsedPath?: string | null;
			courseId?: string | null;
		}): unknown;
		replaceDocumentIndex(docId: string, parsed: Awaited<ReturnType<typeof indexParsedDirectory>>): void;
	};
}

async function collectFilesRecursive(
	baseDir: string,
	prefix: string,
	kind: TransferFileKind,
	out: TransferFileEntry[],
): Promise<void> {
	if (!fs.existsSync(baseDir)) return;
	const entries = await fsp.readdir(baseDir, { withFileTypes: true });
	for (const entry of entries) {
		const abs = path.join(baseDir, entry.name);
		const rel = `${prefix}/${entry.name}`;
		if (entry.isDirectory()) {
			await collectFilesRecursive(abs, rel, kind, out);
		} else if (entry.isFile()) {
			const stat = await fsp.stat(abs);
			const sha256 = await sha256File(abs);
			const fileKind: TransferFileKind =
				kind === "parsed" && /\.(png|jpe?g|webp|gif|svg)$/i.test(entry.name) ? "image" : kind;
			out.push({
				kind: fileKind,
				relativePath: validateTransferPath(rel),
				sizeBytes: stat.size,
				sha256,
			});
		}
	}
}

export async function buildLibraryDocTransferManifest(
	mgr: LibraryManagerLike,
	docId: string,
	transferId = crypto.randomUUID(),
): Promise<FrozenTransferManifest> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) {
		throw new Error(`Document not found: ${docId}`);
	}
	const files: TransferFileEntry[] = [];
	const origRel = doc.originalPath || path.join("originals", doc.id, `${doc.id}.pdf`);
	const origAbs = path.isAbsolute(origRel)
		? origRel
		: path.join(mgr.rootDir, origRel);
	if (fs.existsSync(origAbs)) {
		const stat = await fsp.stat(origAbs);
		const sha256 = await sha256File(origAbs);
		const filename = path.basename(origAbs);
		files.push({
			kind: "original",
			relativePath: validateTransferPath(`original/${filename}`),
			sizeBytes: stat.size,
			sha256,
		});
	}
	if (doc.parsedPath) {
		const parsedAbs = path.isAbsolute(doc.parsedPath)
			? doc.parsedPath
			: path.join(mgr.rootDir, doc.parsedPath);
		await collectFilesRecursive(parsedAbs, "parsed", "parsed", files);
	}
	return freezeTransferManifest(
		{
			docId: doc.id,
			sha256: doc.sha256,
			title: doc.title,
			courseSyncId: doc.courseId ?? null,
			originalFilename: path.basename(origAbs),
			mimeType: doc.mimeType,
		},
		files,
		transferId,
	);
}

export async function readLibraryDocTransferChunk(
	mgr: LibraryManagerLike,
	docId: string,
	relPath: string,
	offset: number,
	length: number,
): Promise<{ data: Buffer; sha256: string; eof: boolean }> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) {
		throw new Error(`Document not found: ${docId}`);
	}
	const safeRel = validateTransferPath(relPath);
	let targetAbs: string;
	if (safeRel.startsWith("original/")) {
		const origRel = doc.originalPath || path.join("originals", doc.id, `${doc.id}.pdf`);
		targetAbs = path.isAbsolute(origRel)
			? origRel
			: path.join(mgr.rootDir, origRel);
	} else if (safeRel.startsWith("parsed/")) {
		if (!doc.parsedPath) {
			throw new Error(`Document ${docId} has no parsedPath`);
		}
		const parsedAbs = path.isAbsolute(doc.parsedPath)
			? doc.parsedPath
			: path.join(mgr.rootDir, doc.parsedPath);
		const subRel = safeRel.slice("parsed/".length);
		targetAbs = path.join(parsedAbs, subRel);
	} else {
		throw new Error(`Unsupported transfer relativePath: ${safeRel}`);
	}

	const stat = await fsp.stat(targetAbs);
	const clampedOffset = Math.max(0, Math.min(offset, stat.size));
	const toRead = Math.max(0, Math.min(length, stat.size - clampedOffset));
	const buf = Buffer.alloc(toRead);
	if (toRead > 0) {
		const fh = await fsp.open(targetAbs, "r");
		try {
			await fh.read(buf, 0, toRead, clampedOffset);
		} finally {
			await fh.close();
		}
	}
	return {
		data: buf,
		sha256: sha256Buffer(buf),
		eof: clampedOffset + toRead >= stat.size,
	};
}

export async function receiveLibraryDocOverLan(opts: {
	mgr: LibraryManagerLike;
	manifest: FrozenTransferManifest;
	fetchChunk: (relPath: string, offset: number, length: number) => Promise<Buffer>;
	qdvlStore?: {
		listReadingPositions(): Array<{
			docId?: string;
			docTitle?: string;
			docSha256?: string | null;
			pageNo: number;
			scrollRatio?: number | null;
			updatedAt: string;
		}>;
		saveReadingPosition(
			input: {
				docId?: string;
				docTitle: string;
				docSha256: string;
				pageNo: number;
				scrollRatio?: number;
				updatedAt: string;
			},
			opts?: { fromRemote?: boolean },
		): unknown;
	};
	courseId?: string | null;
}): Promise<{ localDocId: string; courseId: string | null; transferredBytes: number }> {
	const { mgr, manifest, fetchChunk } = opts;
	const existingBySha = mgr.store.getDocumentBySha256?.(manifest.docSha256);
	const localDocId = existingBySha?.id ?? manifest.docId;
	const ts = Date.now();
	const origRelDir = path.join("originals", localDocId);
	const origRelPath = path.join(origRelDir, manifest.originalFilename || `${localDocId}.pdf`);
	const origAbs = path.join(mgr.rootDir, origRelPath);
	const parsedRelDir = path.join("parsed", localDocId, `lan-${ts}`);
	const parsedAbs = path.join(mgr.rootDir, parsedRelDir);

	let transferredBytes = 0;
	let hasParsed = false;

	for (const entry of manifest.files) {
		const safeRel = validateTransferPath(entry.relativePath);
		const chunks: Buffer[] = [];
		let offset = 0;
		while (offset < entry.sizeBytes || (entry.sizeBytes === 0 && offset === 0)) {
			const chunkLen = entry.sizeBytes === 0 ? 0 : Math.min(LAN_CHUNK_SIZE, entry.sizeBytes - offset);
			const buf = await fetchChunk(safeRel, offset, chunkLen);
			chunks.push(buf);
			offset += buf.length;
			transferredBytes += buf.length;
			if (entry.sizeBytes === 0 || buf.length === 0) break;
		}
		const fullBuf = Buffer.concat(chunks);
		if (sha256Buffer(fullBuf) !== entry.sha256) {
			throw new Error(`Checksum mismatch for ${safeRel}`);
		}
		if (safeRel.startsWith("original/")) {
			await fsp.mkdir(path.dirname(origAbs), { recursive: true });
			await fsp.writeFile(origAbs, fullBuf);
		} else if (safeRel.startsWith("parsed/")) {
			hasParsed = true;
			const subRel = safeRel.slice("parsed/".length);
			const dst = path.join(parsedAbs, subRel);
			await fsp.mkdir(path.dirname(dst), { recursive: true });
			await fsp.writeFile(dst, fullBuf);
		}
	}

	const courseId = opts.courseId ?? manifest.courseSyncId ?? null;
	mgr.store.upsertDocument?.({
		id: localDocId,
		title: manifest.title,
		sha256: manifest.docSha256,
		originalPath: origRelPath,
		mimeType: manifest.mimeType || "application/pdf",
		parsedPath: hasParsed ? parsedRelDir : null,
		courseId,
	});

	if (hasParsed && fs.existsSync(parsedAbs)) {
		const indexed = await indexParsedDirectory({
			libraryRoot: mgr.rootDir,
			docId: localDocId,
			parsedDirAbs: parsedAbs,
		});
		mgr.store.replaceDocumentIndex(localDocId, indexed);
	}

	if (opts.qdvlStore) {
		const positions = opts.qdvlStore.listReadingPositions();
		for (const pos of positions) {
			if (pos.docSha256 === manifest.docSha256 || pos.docId === manifest.docId) {
				opts.qdvlStore.saveReadingPosition(
					{
						docId: localDocId,
						docTitle: pos.docTitle || manifest.title,
						docSha256: manifest.docSha256,
						pageNo: pos.pageNo,
						scrollRatio: pos.scrollRatio ?? undefined,
						updatedAt: pos.updatedAt,
					},
					{ fromRemote: true },
				);
			}
		}
	}

	return { localDocId, courseId, transferredBytes };
}
