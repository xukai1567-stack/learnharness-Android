/**
 * Streaming file I/O, SHA-256 hashing, disk-space checks, and safe path containment
 * for the Course Library. Never buffers large textbooks or ZIP archives into RAM.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { validateSafeRelativePath } from "../../core/library/index.ts";

/** Default minimum free disk space reserve (100 MiB) to keep Android/host healthy. */
export const DEFAULT_MIN_FREE_BYTES = 100 * 1024 * 1024;

export class DiskSpaceError extends Error {
	constructor(
		readonly availableBytes: number,
		readonly requiredBytes: number,
	) {
		super(
			`Insufficient disk space: ${Math.round(availableBytes / (1024 * 1024))} MiB available, `
			+ `need at least ${Math.round(requiredBytes / (1024 * 1024))} MiB.`,
		);
		this.name = "DiskSpaceError";
	}
}

/** Resolve a library-relative path safely within `rootDir`, preventing traversal. */
export function resolveLibraryPath(rootDir: string, relPath: string): string {
	const safeRel = validateSafeRelativePath(relPath);
	const resolvedRoot = path.resolve(rootDir);
	const resolvedTarget = path.resolve(resolvedRoot, safeRel);
	if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
		throw new Error(`Path escapes library root: ${relPath}`);
	}
	return resolvedTarget;
}

/** Check available disk space on the filesystem hosting `dir`. */
export async function getAvailableDiskBytes(dir: string): Promise<number> {
	await fsp.mkdir(dir, { recursive: true });
	const stats = await fsp.statfs(dir);
	return Number(stats.bavail) * Number(stats.bsize);
}

/** Throw `DiskSpaceError` if free space is below `requiredBytes + reserveBytes`. */
export async function assertDiskSpace(
	dir: string,
	requiredBytes: number,
	reserveBytes = DEFAULT_MIN_FREE_BYTES,
): Promise<void> {
	const available = await getAvailableDiskBytes(dir);
	const needed = Math.max(0, requiredBytes) + Math.max(0, reserveBytes);
	if (available < needed) {
		throw new DiskSpaceError(available, needed);
	}
}

/** Stream-hash a file on disk using SHA-256 without loading it into memory. */
export async function hashFileSha256(filePath: string, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
	const hash = createHash("sha256");
	let sizeBytes = 0;
	const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
	try {
		for await (const chunk of stream) {
			signal?.throwIfAborted();
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			hash.update(buf);
			sizeBytes += buf.byteLength;
		}
		return { sha256: hash.digest("hex"), sizeBytes };
	} finally {
		stream.destroy();
	}
}

/** Stream-copy a file to `dstPath` (via atomic `.tmp` rename) while computing SHA-256. */
export async function streamCopyWithSha256(
	srcPath: string,
	dstPath: string,
	opts?: { signal?: AbortSignal; minFreeReserveBytes?: number },
): Promise<{ sha256: string; sizeBytes: number }> {
	const st = await fsp.stat(srcPath);
	if (!st.isFile()) throw new Error("Source path is not a regular file");
	await assertDiskSpace(path.dirname(dstPath), st.size, opts?.minFreeReserveBytes);
	await fsp.mkdir(path.dirname(dstPath), { recursive: true });
	const tmpPath = `${dstPath}.tmp-${process.pid}-${Date.now()}`;
	const hash = createHash("sha256");
	let sizeBytes = 0;
	const reader = fs.createReadStream(srcPath, { highWaterMark: 256 * 1024 });
	const writer = fs.createWriteStream(tmpPath);
	try {
		reader.on("data", (chunk: string | Buffer) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			hash.update(buf);
			sizeBytes += buf.byteLength;
		});
		await pipeline(reader, writer, { signal: opts?.signal });
		await fsp.rename(tmpPath, dstPath);
		return { sha256: hash.digest("hex"), sizeBytes };
	} catch (err) {
		await fsp.rm(tmpPath, { force: true }).catch(() => {});
		throw err;
	}
}

/** Stream a Fetch Response body directly to disk with optional progress & abort support. */
export async function streamResponseToFile(
	response: Response,
	dstPath: string,
	opts?: {
		signal?: AbortSignal;
		maxBytes?: number;
		minFreeReserveBytes?: number;
		onProgress?: (downloadedBytes: number, totalBytes: number | null) => void;
	},
): Promise<{ sha256: string; sizeBytes: number }> {
	if (!response.ok || !response.body) {
		throw new Error(`HTTP download failed (${response.status})`);
	}
	const contentLengthHeader = response.headers.get("content-length");
	const totalBytes = contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
	if (totalBytes !== null) {
		if (opts?.maxBytes !== undefined && totalBytes > opts.maxBytes) {
			throw new Error(`Download exceeds maximum allowed size (${opts.maxBytes} bytes)`);
		}
		await assertDiskSpace(path.dirname(dstPath), totalBytes, opts?.minFreeReserveBytes);
	}
	await fsp.mkdir(path.dirname(dstPath), { recursive: true });
	const tmpPath = `${dstPath}.tmp-${process.pid}-${Date.now()}`;
	const hash = createHash("sha256");
	let sizeBytes = 0;
	const nodeStream = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream);
	const writer = fs.createWriteStream(tmpPath);
	try {
		nodeStream.on("data", (chunk: Buffer) => {
			sizeBytes += chunk.byteLength;
			if (opts?.maxBytes !== undefined && sizeBytes > opts.maxBytes) {
				nodeStream.destroy(new Error(`Download exceeds maximum allowed size (${opts.maxBytes} bytes)`));
				return;
			}
			hash.update(chunk);
			opts?.onProgress?.(sizeBytes, totalBytes);
		});
		await pipeline(nodeStream, writer, { signal: opts?.signal });
		await fsp.rename(tmpPath, dstPath);
		return { sha256: hash.digest("hex"), sizeBytes };
	} catch (err) {
		await fsp.rm(tmpPath, { force: true }).catch(() => {});
		throw err;
	}
}
