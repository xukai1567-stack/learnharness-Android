import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { renderOpenPdfPage } from "../../agent/subagents/headless.ts";
import { openPdfBytes } from "../../agent/subagents/pdf-ops.ts";
import { resolveLibraryPath } from "./disk.ts";
import type { LibraryManager } from "./manager.ts";

export type PageRenderErrorCode = "not_found" | "not_pdf" | "original_missing" | "out_of_range";

export class PageRenderUnavailableError extends Error {
	readonly code: PageRenderErrorCode;

	constructor(code: PageRenderErrorCode, message: string) {
		super(message);
		this.name = "PageRenderUnavailableError";
		this.code = code;
	}
}

interface OpenedPdfHandle {
	docId: string;
	doc: Awaited<ReturnType<typeof openPdfBytes>>["doc"];
	task: Awaited<ReturnType<typeof openPdfBytes>>["task"];
	timer: ReturnType<typeof setTimeout> | null;
}

const PDF_HANDLE_IDLE_MS = 60_000;
let activePdfHandle: OpenedPdfHandle | null = null;
let renderQueue: Promise<void> = Promise.resolve();

async function closeActivePdfHandle(): Promise<void> {
	const current = activePdfHandle;
	if (!current) return;
	activePdfHandle = null;
	if (current.timer) clearTimeout(current.timer);
	await current.task.destroy().catch(() => {});
}

function scheduleIdleClose(handle: OpenedPdfHandle): void {
	if (handle.timer) clearTimeout(handle.timer);
	handle.timer = setTimeout(() => {
		if (activePdfHandle === handle) {
			void closeActivePdfHandle();
		}
	}, PDF_HANDLE_IDLE_MS);
	if (typeof handle.timer.unref === "function") handle.timer.unref();
}

async function getOrOpenPdf(
	docId: string,
	pdfAbsPath: string,
	signal?: AbortSignal,
): Promise<OpenedPdfHandle["doc"]> {
	if (activePdfHandle && activePdfHandle.docId === docId) {
		scheduleIdleClose(activePdfHandle);
		return activePdfHandle.doc;
	}
	await closeActivePdfHandle();
	const bytes = await fsp.readFile(pdfAbsPath, { signal });
	const { doc, task } = await openPdfBytes(new Uint8Array(bytes), signal);
	const handle: OpenedPdfHandle = { docId, doc, task, timer: null };
	activePdfHandle = handle;
	scheduleIdleClose(handle);
	return doc;
}

function serializeRender<T>(fn: () => Promise<T>): Promise<T> {
	const next = renderQueue.then(fn, fn);
	renderQueue = next.then(() => undefined, () => undefined);
	return next;
}

export function getPageRenderCacheDir(rootDir: string, docId: string): string {
	return path.join(rootDir, "cache", "page-renders", docId);
}

async function readCachedPageCount(cacheDir: string, fallback: number): Promise<number> {
	try {
		const raw = JSON.parse(await fsp.readFile(path.join(cacheDir, "meta.json"), "utf8")) as { pageCount?: unknown };
		if (typeof raw.pageCount === "number" && raw.pageCount > 0) return raw.pageCount;
	} catch {
		// Fall back to document pageCount.
	}
	return fallback;
}

/**
 * Render a single original PDF page to PNG with disk caching and serialized
 * single-document handle reuse to keep mobile memory footprint low.
 */
export async function renderLibraryPdfPage(
	mgr: LibraryManager,
	docId: string,
	pageNo: number,
	signal?: AbortSignal,
): Promise<{ absPath: string; pageCount: number }> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) {
		throw new PageRenderUnavailableError("not_found", `Document not found: ${docId}`);
	}
	const isPdf = doc.mimeType === "application/pdf" || doc.originalFilename.toLowerCase().endsWith(".pdf");
	if (!isPdf) {
		throw new PageRenderUnavailableError("not_pdf", "仅 PDF 教材支持原页对照预览");
	}
	const pdfAbs = resolveLibraryPath(mgr.rootDir, doc.originalRelPath);
	if (!fs.existsSync(pdfAbs)) {
		throw new PageRenderUnavailableError("original_missing", "原文件已被清理，无法渲染原书页面");
	}
	if (!Number.isInteger(pageNo) || pageNo < 1) {
		throw new PageRenderUnavailableError("out_of_range", `Invalid page number: ${pageNo}`);
	}

	const cacheDir = getPageRenderCacheDir(mgr.rootDir, docId);
	const targetAbs = path.join(cacheDir, `p${pageNo}.png`);
	if (fs.existsSync(targetAbs)) {
		const pageCount = await readCachedPageCount(cacheDir, doc.pageCount || pageNo);
		return { absPath: targetAbs, pageCount };
	}

	return serializeRender(async () => {
		if (fs.existsSync(targetAbs)) {
			const pageCount = await readCachedPageCount(cacheDir, doc.pageCount || pageNo);
			return { absPath: targetAbs, pageCount };
		}
		const pdfDoc = await getOrOpenPdf(docId, pdfAbs, signal);
		const numPages = pdfDoc.numPages;
		if (pageNo > numPages) {
			throw new PageRenderUnavailableError("out_of_range", `该 PDF 共 ${numPages} 页，第 ${pageNo} 页不存在`);
		}
		const page = await pdfDoc.getPage(pageNo);
		const png = await renderOpenPdfPage(page, { dpi: 150, fitLongSide: 1600 }, signal);

		await fsp.mkdir(cacheDir, { recursive: true });
		const tmpAbs = path.join(cacheDir, `.p${pageNo}.${Date.now()}.tmp`);
		await fsp.writeFile(tmpAbs, png);
		await fsp.rename(tmpAbs, targetAbs);
		await fsp.writeFile(path.join(cacheDir, "meta.json"), JSON.stringify({ pageCount: numPages }), "utf8").catch(() => {});

		return { absPath: targetAbs, pageCount: numPages };
	});
}
