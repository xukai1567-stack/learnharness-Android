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
