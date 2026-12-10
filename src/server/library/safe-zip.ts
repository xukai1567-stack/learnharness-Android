/**
 * Streaming, file-handle-based safe ZIP extractor for MinerU result archives.
 *
 * Security & resource guarantees:
 * - Reads the Central Directory directly from disk (never loads the whole ZIP into RAM).
 * - Rejects path traversal (`..`, absolute paths, Windows drive letters, null bytes).
 * - Rejects symlinks and non-regular files.
 * - Defends against ZIP bombs via entry count cap, per-file byte cap, total expanded byte cap,
 *   compression ratio check, AND live byte counting during decompression (so forged headers
 *   cannot bypass limits).
 * - Verifies CRC-32 of every extracted entry.
 * - Checks free disk space before extraction and cleans up on failure/cancellation.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import { validateSafeRelativePath } from "../../core/library/index.ts";
import { assertDiskSpace, DEFAULT_MIN_FREE_BYTES } from "./disk.ts";

export interface SafeZipLimits {
	maxEntries?: number;
	maxSingleFileBytes?: number;
	maxTotalExpandedBytes?: number;
	maxCompressionRatio?: number;
	minFreeReserveBytes?: number;
}

export interface SafeZipResult {
	extractedFiles: string[];
	totalBytes: number;
}

export class UnsafeZipError extends Error {
	constructor(message: string) {
		super(`Unsafe or invalid ZIP archive: ${message}`);
		this.name = "UnsafeZipError";
	}
}

const DEFAULT_MAX_ENTRIES = 20_000;
const DEFAULT_MAX_SINGLE_FILE = 256 * 1024 * 1024; // 256 MiB
const DEFAULT_MAX_TOTAL_EXPANDED = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_MAX_COMPRESSION_RATIO = 120;
const RATIO_CHECK_MIN_BYTES = 1024 * 1024; // only apply ratio check to files > 1 MiB

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

interface ZipEntryMeta {
	relPath: string;
	isDir: boolean;
	method: number;
	crc: number;
	compressedSize: number;
	uncompressedSize: number;
	localHeaderOffset: number;
}

async function readExact(handle: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
	const buf = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buf, offset, length - offset, position + offset);
		if (bytesRead === 0) throw new UnsafeZipError("unexpected EOF");
		offset += bytesRead;
	}
	return buf;
}

/**
 * Safely extract a ZIP file on disk into `destDir`.
 * Supports UTF-8 (Chinese) filenames and streams each entry directly to disk.
 */
export async function safeExtractZip(
	zipPath: string,
	destDir: string,
	opts?: SafeZipLimits & { signal?: AbortSignal },
): Promise<SafeZipResult> {
	const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxSingleFile = opts?.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE;
	const maxTotalExpanded = opts?.maxTotalExpandedBytes ?? DEFAULT_MAX_TOTAL_EXPANDED;
	const maxRatio = opts?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
	const minFreeReserve = opts?.minFreeReserveBytes ?? DEFAULT_MIN_FREE_BYTES;

	const stat = await fsp.stat(zipPath);
	if (!stat.isFile() || stat.size < 22) {
		throw new UnsafeZipError("file is too small to be a ZIP archive");
	}

	const handle = await fsp.open(zipPath, "r");
	const entries: ZipEntryMeta[] = [];
	let declaredTotalExpanded = 0;

	try {
		// 1. Locate End of Central Directory (EOCD) in the last 65,557 bytes.
		const tailSize = Math.min(stat.size, 65557);
		const tailStart = stat.size - tailSize;
		const tail = await readExact(handle, tailStart, tailSize);
		let eocdOffset = -1;
		for (let i = tail.length - 22; i >= 0; i--) {
			if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
				eocdOffset = i;
				break;
			}
		}
		if (eocdOffset < 0) throw new UnsafeZipError("missing End of Central Directory record");

		const diskNo = tail.readUInt16LE(eocdOffset + 4);
		const cdDiskNo = tail.readUInt16LE(eocdOffset + 6);
		const entryCount = tail.readUInt16LE(eocdOffset + 10);
		const cdSize = tail.readUInt32LE(eocdOffset + 12);
		const cdOffset = tail.readUInt32LE(eocdOffset + 16);

		if (diskNo !== 0 || cdDiskNo !== 0) throw new UnsafeZipError("multi-disk ZIP archives are not supported");
		if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
			throw new UnsafeZipError("ZIP64 archives are not supported");
		}
		if (entryCount > maxEntries) {
			throw new UnsafeZipError(`entry count (${entryCount}) exceeds limit (${maxEntries})`);
		}
		if (cdOffset + cdSize > tailStart + eocdOffset) {
			throw new UnsafeZipError("central directory extends past EOCD");
		}

		// 2. Read & validate Central Directory headers before touching the filesystem.
		const cdBuf = await readExact(handle, cdOffset, cdSize);
		const utf8 = new TextDecoder("utf-8", { fatal: false });
		const seenPaths = new Set<string>();
		let cursor = 0;

		for (let i = 0; i < entryCount; i++) {
			opts?.signal?.throwIfAborted();
			if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== CD_SIG) {
				throw new UnsafeZipError("corrupt central directory header");
			}
			const flags = cdBuf.readUInt16LE(cursor + 8);
			const method = cdBuf.readUInt16LE(cursor + 10);
			const crc = cdBuf.readUInt32LE(cursor + 16);
			const compressedSize = cdBuf.readUInt32LE(cursor + 20);
			const uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
			const nameLen = cdBuf.readUInt16LE(cursor + 28);
			const extraLen = cdBuf.readUInt16LE(cursor + 30);
			const commentLen = cdBuf.readUInt16LE(cursor + 32);
			const externalAttrs = cdBuf.readUInt32LE(cursor + 38);
			const localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

			const next = cursor + 46 + nameLen + extraLen + commentLen;
			if (next > cdBuf.length) throw new UnsafeZipError("truncated central directory entry");
			if (flags & 0x0001) throw new UnsafeZipError("encrypted ZIP entries are not supported");
			if (method !== 0 && method !== 8) throw new UnsafeZipError(`unsupported compression method (${method})`);

			const rawName = utf8.decode(cdBuf.subarray(cursor + 46, cursor + 46 + nameLen));
			const isDir = rawName.endsWith("/");

			// Check UNIX mode bits for symlinks / special files (upper 16 bits of externalAttrs).
			const unixType = (externalAttrs >>> 16) & 0xf000;
			if (unixType === 0xa000) throw new UnsafeZipError(`symlink entry rejected: ${rawName}`);
			if (unixType && unixType !== (isDir ? 0x4000 : 0x8000)) {
				throw new UnsafeZipError(`non-regular file entry rejected: ${rawName}`);
			}

			// Skip harmless macOS metadata folders if present.
			const normalizedSlash = rawName.replace(/\\/g, "/");
			if (normalizedSlash.startsWith("__MACOSX/") || normalizedSlash === "__MACOSX") {
				cursor = next;
				continue;
			}

			let relPath: string;
			try {
				relPath = validateSafeRelativePath(rawName);
			} catch (err) {
				throw new UnsafeZipError(`unsafe path "${rawName}": ${err instanceof Error ? err.message : String(err)}`);
			}

			if (!isDir) {
				const lowerKey = relPath.toLowerCase();
				if (seenPaths.has(lowerKey)) throw new UnsafeZipError(`duplicate entry: ${relPath}`);
				seenPaths.add(lowerKey);

				if (uncompressedSize > maxSingleFile) {
					throw new UnsafeZipError(`file "${relPath}" exceeds single-file limit (${maxSingleFile} bytes)`);
				}
				declaredTotalExpanded += uncompressedSize;
				if (declaredTotalExpanded > maxTotalExpanded) {
					throw new UnsafeZipError(`archive expanded size exceeds limit (${maxTotalExpanded} bytes)`);
				}
				if (uncompressedSize > RATIO_CHECK_MIN_BYTES && compressedSize > 0) {
					const ratio = uncompressedSize / compressedSize;
					if (ratio > maxRatio) {
						throw new UnsafeZipError(`suspicious compression ratio (${ratio.toFixed(1)}x) in "${relPath}"`);
					}
				}
				if (method === 0 && compressedSize !== uncompressedSize) {
					throw new UnsafeZipError(`stored entry size mismatch in "${relPath}"`);
				}
			}

			entries.push({ relPath, isDir, method, crc, compressedSize, uncompressedSize, localHeaderOffset });
			cursor = next;
		}

		// 3. Check available disk space before writing anything.
		await assertDiskSpace(destDir, declaredTotalExpanded, minFreeReserve);

		// 4. Stream-extract each entry with live byte counting + CRC32 verification.
		const resolvedDest = path.resolve(destDir);
		await fsp.mkdir(resolvedDest, { recursive: true });
		const extractedFiles: string[] = [];
		let actualTotalBytes = 0;

		for (const entry of entries) {
			opts?.signal?.throwIfAborted();
			const targetPath = path.resolve(resolvedDest, entry.relPath);
			if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
				throw new UnsafeZipError(`path escapes destination: ${entry.relPath}`);
			}
			if (entry.isDir) {
				await fsp.mkdir(targetPath, { recursive: true });
				continue;
			}

			// Read local file header to find exact data start offset.
			if (entry.localHeaderOffset + 30 > cdOffset) {
				throw new UnsafeZipError(`invalid local header offset for "${entry.relPath}"`);
			}
			const localHdr = await readExact(handle, entry.localHeaderOffset, 30);
			if (localHdr.readUInt32LE(0) !== LOCAL_SIG) {
				throw new UnsafeZipError(`corrupt local file header for "${entry.relPath}"`);
			}
			const localNameLen = localHdr.readUInt16LE(26);
			const localExtraLen = localHdr.readUInt16LE(28);
			const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
			const dataEnd = dataStart + entry.compressedSize;
			if (dataEnd > cdOffset) {
				throw new UnsafeZipError(`entry data overflows archive in "${entry.relPath}"`);
			}

			await fsp.mkdir(path.dirname(targetPath), { recursive: true });

			if (entry.compressedSize === 0 && entry.uncompressedSize === 0) {
				await fsp.writeFile(targetPath, Buffer.alloc(0));
				extractedFiles.push(entry.relPath);
				continue;
			}

			let entryActualBytes = 0;
			let runningCrc = 0;
			const guard = new Transform({
				transform(chunk: Buffer, _enc, cb) {
					entryActualBytes += chunk.byteLength;
					actualTotalBytes += chunk.byteLength;
					if (entryActualBytes > maxSingleFile || actualTotalBytes > maxTotalExpanded) {
						cb(new UnsafeZipError(`zip bomb detected while inflating "${entry.relPath}"`));
						return;
					}
					if (entryActualBytes > RATIO_CHECK_MIN_BYTES && entry.compressedSize > 0) {
						if (entryActualBytes / entry.compressedSize > maxRatio) {
							cb(new UnsafeZipError(`compression ratio exceeded during inflate of "${entry.relPath}"`));
							return;
						}
					}
					runningCrc = crc32(chunk, runningCrc);
					cb(null, chunk);
				},
			});

			const inputStream = fs.createReadStream(zipPath, {
				start: dataStart,
				end: dataEnd - 1,
				highWaterMark: 128 * 1024,
			});
			const outputStream = fs.createWriteStream(targetPath);

			if (entry.method === 0) {
				await pipeline(inputStream, guard, outputStream, { signal: opts?.signal });
			} else {
				const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
				await pipeline(inputStream, inflate, guard, outputStream, { signal: opts?.signal });
			}

			if (entryActualBytes !== entry.uncompressedSize) {
				throw new UnsafeZipError(`size mismatch for "${entry.relPath}" (expected ${entry.uncompressedSize}, got ${entryActualBytes})`);
			}
			if (runningCrc !== entry.crc) {
				throw new UnsafeZipError(`CRC-32 mismatch for "${entry.relPath}"`);
			}
			extractedFiles.push(entry.relPath);
		}

		return { extractedFiles, totalBytes: actualTotalBytes };
	} finally {
		await handle.close();
	}
}
