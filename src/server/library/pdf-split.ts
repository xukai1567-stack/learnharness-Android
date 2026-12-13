/**
 * Local PDF inspection and lossless page-range splitting (pdf-lib, pure JS —
 * works unchanged inside the Android Node.js runtime, no native deps).
 *
 * Pages are copied object-for-object with `copyPages`: embedded images, fonts
 * and content streams are carried over byte-for-byte (no re-encoding, no
 * downsampling). The source PDF is only ever read.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import v8 from "node:v8";
import { PDFDocument, ParseSpeeds } from "pdf-lib";
import {
	bisectRange,
	renumberRanges,
	type SplitRange,
} from "../../core/library/index.ts";

export class PdfSplitError extends Error {
	constructor(readonly code: "encrypted" | "too_large_for_memory" | "unreadable" | "page_too_large", message: string) {
		super(message);
		this.name = "PdfSplitError";
	}
}

/** pdf-lib builds a full object graph; reserve headroom against the V8 heap limit. */
const HEAP_FACTOR = 2.5;

export function assertEnoughMemoryToSplit(sourceBytes: number): void {
	const heapLimit = v8.getHeapStatistics().heap_size_limit;
	if (sourceBytes * HEAP_FACTOR > heapLimit * 0.8) {
		const mb = (n: number) => Math.round(n / (1024 * 1024));
		throw new PdfSplitError(
			"too_large_for_memory",
			`PDF（${mb(sourceBytes)} MiB）过大，当前设备内存不足以在本机安全拆分（可用堆约 ${mb(heapLimit)} MiB）。请先用其他工具将其拆成多个文件再导入。`,
		);
	}
}

async function loadPdf(bytes: Uint8Array): Promise<PDFDocument> {
	try {
		// Slow/Fast parse speeds yield to the event loop periodically, which keeps
		// the Android server responsive while a thousand-page file is parsed.
		return await PDFDocument.load(bytes, {
			ignoreEncryption: true,
			updateMetadata: false,
			throwOnInvalidObject: false,
			parseSpeed: ParseSpeeds.Fast,
		});
	} catch (err) {
		throw new PdfSplitError("unreadable", `无法读取 PDF 页面结构：${err instanceof Error ? err.message : String(err)}`);
	}
}

export interface PdfInspection {
	pageCount: number;
	sizeBytes: number;
	encrypted: boolean;
}

/** Count pages locally (never uploads anything). */
export async function inspectPdf(file: string): Promise<PdfInspection> {
	const st = await fsp.stat(file);
	assertEnoughMemoryToSplit(st.size);
	const doc = await loadPdf(await fsp.readFile(file));
	try {
		return { pageCount: doc.getPageCount(), sizeBytes: st.size, encrypted: doc.isEncrypted };
	} catch (err) {
		throw new PdfSplitError("unreadable", `无法读取 PDF 页面结构：${err instanceof Error ? err.message : String(err)}`);
	}
}

export function chunkFileName(sourceName: string, range: SplitRange): string {
	const stem = path.parse(sourceName).name.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 80) || "book";
	return `${stem}.p${range.startPage}-${range.endPage}.pdf`;
}

export interface WrittenChunk {
	range: SplitRange;
	fileName: string;
	sizeBytes: number;
}

async function writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	await fsp.writeFile(tmp, bytes);
	await fsp.rename(tmp, file);
}

async function buildChunk(src: PDFDocument, range: SplitRange): Promise<Uint8Array> {
	const out = await PDFDocument.create();
	const indices = Array.from({ length: range.pageCount }, (_, i) => range.startPage - 1 + i);
	const pages = await out.copyPages(src, indices);
	for (const page of pages) out.addPage(page);
	return out.save({ useObjectStreams: true, addDefaultPage: false });
}

/**
 * Write every range as a standalone PDF into `outDir`. If a piece exceeds
 * `maxBytes` it is bisected (and its halves re-checked), so the returned list
 * may be longer than `ranges`. Pass `bisect: false` to rewrite an existing
 * plan exactly.
 */
export async function writePdfChunks(params: {
	sourceFile: string;
	sourceName: string;
	ranges: readonly SplitRange[];
	outDir: string;
	maxBytes: number;
	bisect: boolean;
	onlyIndexes?: ReadonlySet<number>;
	signal?: AbortSignal;
	onProgress?: (done: number, total: number) => void;
}): Promise<WrittenChunk[]> {
	const { sourceFile, sourceName, outDir, maxBytes, signal } = params;
	const st = await fsp.stat(sourceFile);
	assertEnoughMemoryToSplit(st.size);
	await fsp.mkdir(outDir, { recursive: true });
	const src = await loadPdf(await fsp.readFile(sourceFile));
	if (src.isEncrypted) {
		throw new PdfSplitError("encrypted", "PDF 已加密，无法在本地拆分。请先解除加密后再导入。");
	}

	const queue: SplitRange[] = [...params.ranges];
	const written: WrittenChunk[] = [];
	const total = params.ranges.length;
	let processed = 0;

	while (queue.length > 0) {
		signal?.throwIfAborted();
		const range = queue.shift()!;
		const skip = params.onlyIndexes && !params.onlyIndexes.has(range.index);
		if (skip) {
			written.push({ range, fileName: chunkFileName(sourceName, range), sizeBytes: 0 });
			continue;
		}
		const bytes = await buildChunk(src, range);
		if (bytes.byteLength > maxBytes) {
			if (!params.bisect) {
				throw new PdfSplitError("page_too_large", `分片 ${range.startPage}-${range.endPage} 体积 ${bytes.byteLength} 字节超过限制，且计划不允许再拆分`);
			}
			if (range.pageCount < 2) {
				throw new PdfSplitError("page_too_large", `第 ${range.startPage} 页单页体积已超过 MinerU 文件大小限制，无法继续拆分`);
			}
			const [a, b] = bisectRange(range);
			queue.unshift(a, b);
			continue;
		}
		const fileName = chunkFileName(sourceName, range);
		await writeAtomic(path.join(outDir, fileName), bytes);
		written.push({ range, fileName, sizeBytes: bytes.byteLength });
		processed++;
		params.onProgress?.(Math.min(processed, total), total);
		// Give the event loop (and GC) a breather between large pieces.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}

	const ordered = written.sort((x, y) => x.range.startPage - y.range.startPage);
	const renumbered = renumberRanges(ordered.map((w) => w.range));
	// File names depend only on the page span, so renumbering never orphans a file.
	return ordered.map((w, i) => ({ range: renumbered[i]!, fileName: w.fileName, sizeBytes: w.sizeBytes }));
}
