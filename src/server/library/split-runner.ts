/**
 * Whole-textbook parsing for PDFs that exceed MinerU's per-file limits.
 *
 * The user sees ONE parse job. Internally the PDF is split locally (lossless,
 * original untouched) into ≤200-page pieces which are submitted through a
 * bounded-concurrency queue. Every piece's remote ids/state live in a small
 * `plan.json` so an app restart (or a retry after the daily quota ran out)
 * resumes exactly where it stopped instead of re-uploading finished pieces.
 *
 * Layout under `<library>/tmp/split/<jobId>/` (deleted after a successful merge):
 *   plan.json            persisted split plan + per-piece job state
 *   <name>.pA-B.pdf      the temporary pieces
 *   out-NNN/             each piece's extracted MinerU result
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	formatPageRanges,
	planPageRanges,
	validateRangePartition,
	type MergeReport,
	type SplitRange,
} from "../../core/library/index.ts";
import { assertDiskSpace } from "./disk.ts";
import { inspectPdf, PdfSplitError, writePdfChunks } from "./pdf-split.ts";
import { ChunkIncompleteError, mergeChunkOutputs, validateChunkOutput } from "./split-merge.ts";
import type { ParseExecutionContext } from "./provider.ts";

export type ChunkStatus = "pending" | "active" | "extracted";

export interface ChunkRecord {
	index: number;
	startPage: number;
	endPage: number;
	pageCount: number;
	fileName: string;
	sizeBytes: number;
	status: ChunkStatus;
	remoteBatchId: string | null;
	remoteZipUrl: string | null;
	remoteTokenId: string | null;
	attempts: number;
	phase: string;
	progress: number;
	error: string | null;
}

export interface SplitPlan {
	version: 1;
	docId: string;
	jobId: string;
	sourceSha256: string;
	sourceBytes: number;
	totalPages: number;
	maxPages: number;
	maxBytes: number;
	createdAt: string;
	chunks: ChunkRecord[];
}

export class SplitFatalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SplitFatalError";
	}
}

export interface SplitRunnerDeps {
	/** Parse one piece (reuses the multi-token failover flow). */
	runChunk(chunkCtx: ParseExecutionContext): Promise<void>;
	/** Errors that make every remaining piece pointless (e.g. all tokens exhausted). */
	isFatal(err: unknown): boolean;
	/** Errors after which the remote batch is useless and the piece must be re-uploaded. */
	needsReupload(err: unknown): boolean;
	maxPages: number;
	maxBytes: number;
	concurrency: number;
	maxAttemptsPerChunk?: number;
}

export function splitWorkDir(tempDirAbs: string, jobId: string): string {
	return path.join(tempDirAbs, "split", jobId);
}

function planPath(workDir: string): string {
	return path.join(workDir, "plan.json");
}

function chunkOutDir(workDir: string, index: number): string {
	return path.join(workDir, `out-${String(index + 1).padStart(3, "0")}`);
}

function savePlan(workDir: string, plan: SplitPlan): void {
	fs.mkdirSync(workDir, { recursive: true });
	const file = planPath(workDir);
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify(plan, null, 2) + "\n", "utf8");
	fs.renameSync(tmp, file);
}

export function readSplitPlan(workDir: string): SplitPlan | null {
	try {
		const raw = JSON.parse(fs.readFileSync(planPath(workDir), "utf8")) as SplitPlan;
		if (raw.version !== 1 || !Array.isArray(raw.chunks) || raw.chunks.length === 0) return null;
		return raw;
	} catch {
		return null;
	}
}

/** Lightweight summary for UI/API without exposing file paths. */
export function summarizeSplitPlan(plan: SplitPlan): { totalPages: number; chunks: number; extracted: number; active: number } {
	return {
		totalPages: plan.totalPages,
		chunks: plan.chunks.length,
		extracted: plan.chunks.filter((c) => c.status === "extracted").length,
		active: plan.chunks.filter((c) => c.status === "active").length,
	};
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(signal.reason ?? new Error("Aborted")); return; }
		const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
		const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("Aborted")); };
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function isPdfDocument(ctx: ParseExecutionContext): boolean {
	return ctx.doc.mimeType === "application/pdf" || /\.pdf$/i.test(ctx.doc.originalFilename);
}

function toRange(c: ChunkRecord): SplitRange {
	return { index: c.index, startPage: c.startPage, endPage: c.endPage, pageCount: c.pageCount };
}

/**
 * Returns `false` when the document does not need splitting (caller runs the
 * ordinary single-file flow); returns `true` after the merged result has been
 * written into `ctx.parsedOutputDirAbs`. Throws if any piece is missing —
 * a partial result is never reported as success.
 */
export async function runSplitParse(ctx: ParseExecutionContext, deps: SplitRunnerDeps): Promise<boolean> {
	if (!isPdfDocument(ctx)) return false;
	const workDir = splitWorkDir(ctx.tempDirAbs, ctx.job.id);
	let plan = readSplitPlan(workDir);

	if (plan && (plan.sourceSha256 !== ctx.doc.sha256 || plan.docId !== ctx.doc.id || validateRangePartition(plan.chunks.map(toRange), plan.totalPages))) {
		await fsp.rm(workDir, { recursive: true, force: true });
		plan = null;
	}

	if (!plan) {
		let inspection;
		try {
			inspection = await inspectPdf(ctx.originalFileAbs);
		} catch (err) {
			if (err instanceof PdfSplitError) {
				if (err.code === "too_large_for_memory") {
					throw new PdfSplitError(
						"too_large_for_memory",
						`${err.message} 请先在本地拆分或压缩该 PDF 后再导入（已阻止回退到整本上传）。`,
					);
				}
				const fileSize = fs.existsSync(ctx.originalFileAbs) ? fs.statSync(ctx.originalFileAbs).size : ctx.doc.sizeBytes;
				if (fileSize > deps.maxBytes) {
					const mb = Math.round(fileSize / (1024 * 1024));
					const limitMb = Math.round(deps.maxBytes / (1024 * 1024));
					throw new PdfSplitError(
						err.code,
						`PDF 体积（${mb} MB）超过 MinerU 单文件上限（${limitMb} MB），且本机无法自动拆分（${err.message}）。请先在本地拆分或压缩后再导入。`,
					);
				}
				// Unreadable / encrypted but within single-file size limit: let the single-file flow try.
				return false;
			}
			throw err;
		}
		if (inspection.pageCount <= deps.maxPages && inspection.sizeBytes <= deps.maxBytes) return false;
		if (inspection.encrypted) {
			throw new PdfSplitError("encrypted", `PDF 共 ${inspection.pageCount} 页且已加密，无法在本地拆分。请先解除加密后再导入。`);
		}

		// Disk preflight: pieces (~1x) + extracted results/images (~1x) + merged copy (~0.5x).
		await assertDiskSpace(ctx.tempDirAbs, Math.ceil(inspection.sizeBytes * 2.5));

		const planned = planPageRanges(inspection.pageCount, deps.maxPages);
		ctx.updateJob({
			state: "uploading",
			progress: 3,
			message: `教材共 ${inspection.pageCount} 页，超过 MinerU 单文件上限，正在本地无损拆分为 ${planned.length} 份…`,
		});
		await fsp.rm(workDir, { recursive: true, force: true });
		const written = await writePdfChunks({
			sourceFile: ctx.originalFileAbs,
			sourceName: ctx.doc.originalFilename,
			ranges: planned,
			outDir: workDir,
			maxBytes: deps.maxBytes,
			bisect: true,
			signal: ctx.signal,
			onProgress: (done, total) => ctx.updateJob({ progress: 3 + Math.round((done / total) * 5), message: `正在本地拆分 PDF（${done}/${total}）…` }),
		});
		plan = {
			version: 1,
			docId: ctx.doc.id,
			jobId: ctx.job.id,
			sourceSha256: ctx.doc.sha256,
			sourceBytes: inspection.sizeBytes,
			totalPages: inspection.pageCount,
			maxPages: deps.maxPages,
			maxBytes: deps.maxBytes,
			createdAt: new Date().toISOString(),
			chunks: written.map((w) => ({
				index: w.range.index,
				startPage: w.range.startPage,
				endPage: w.range.endPage,
				pageCount: w.range.pageCount,
				fileName: w.fileName,
				sizeBytes: w.sizeBytes,
				status: "pending" as ChunkStatus,
				remoteBatchId: null,
				remoteZipUrl: null,
				remoteTokenId: null,
				attempts: 0,
				phase: "pending",
				progress: 0,
				error: null,
			})),
		};
		const partition = validateRangePartition(plan.chunks.map(toRange), plan.totalPages);
		if (partition) throw new Error(`内部错误：拆分计划不完整（${partition}）`);
		savePlan(workDir, plan);
	} else {
		// Resume: regenerate any piece file that is still needed but missing on disk.
		const missing = new Set<number>();
		for (const c of plan.chunks) {
			const needsFile = c.status !== "extracted" && !c.remoteBatchId && !c.remoteZipUrl;
			if (needsFile && !fs.existsSync(path.join(workDir, c.fileName))) missing.add(c.index);
		}
		if (missing.size > 0) {
			ctx.updateJob({ state: "uploading", progress: 4, message: "正在恢复缺失的 PDF 分片…" });
			await writePdfChunks({
				sourceFile: ctx.originalFileAbs,
				sourceName: ctx.doc.originalFilename,
				ranges: plan.chunks.map(toRange),
				outDir: workDir,
				maxBytes: plan.maxBytes,
				bisect: false,
				onlyIndexes: missing,
				signal: ctx.signal,
			});
		}
		// A piece marked extracted whose result vanished is simply re-run (free if a zip URL/batch is known).
		for (const c of plan.chunks) {
			if (c.status === "extracted" && !fs.existsSync(chunkOutDir(workDir, c.index))) c.status = "active";
		}
		savePlan(workDir, plan);
	}

	const livePlan = plan;
	const total = livePlan.chunks.length;
	const maxAttempts = deps.maxAttemptsPerChunk ?? 3;

	const reportOverall = () => {
		const extracted = livePlan.chunks.filter((c) => c.status === "extracted").length;
		const frac = livePlan.chunks.reduce((sum, c) => sum + (c.status === "extracted" ? 1 : Math.min(0.95, c.progress / 100)), 0) / total;
		const running = livePlan.chunks.filter((c) => c.status === "active");
		const phases = new Map<string, number>();
		for (const c of running) phases.set(c.phase, (phases.get(c.phase) ?? 0) + 1);
		const label: Record<string, string> = { uploading: "上传", queued_parse: "排队", parsing: "解析", downloading: "下载", indexing: "解压" };
		const detail = [...phases.entries()].map(([p, n]) => `${label[p] ?? p} ${n}`).join("、");
		ctx.updateJob({
			state: running.some((c) => c.phase === "uploading") ? "uploading" : "parsing",
			progress: 8 + Math.round(frac * 72),
			message: `整本教材 ${livePlan.totalPages} 页 · 分 ${total} 份 · 已完成 ${extracted}/${total}${detail ? `（${detail}）` : ""}`,
		});
	};

	const pending = livePlan.chunks.filter((c) => c.status !== "extracted");
	if (pending.length > 0) {
		const poolCtl = new AbortController();
		const onParentAbort = () => poolCtl.abort(ctx.signal.reason);
		if (ctx.signal.aborted) onParentAbort(); else ctx.signal.addEventListener("abort", onParentAbort, { once: true });
		let firstError: unknown = null;
		let failedChunk: ChunkRecord | null = null;
		let cursor = 0;

		const runOne = async (chunk: ChunkRecord): Promise<void> => {
			const range = toRange(chunk);
			const outDir = chunkOutDir(workDir, chunk.index);
			let attempt = 0;
			for (;;) {
				poolCtl.signal.throwIfAborted();
				attempt++;
				chunk.status = "active";
				chunk.error = null;
				savePlan(workDir, livePlan);
				const chunkCtx: ParseExecutionContext = {
					...ctx,
					signal: poolCtl.signal,
					job: {
						...ctx.job,
						id: `${ctx.job.id}.c${chunk.index + 1}`,
						remoteBatchId: chunk.remoteBatchId,
						remoteTaskId: null,
						remoteZipUrl: chunk.remoteZipUrl,
						remoteTokenId: chunk.remoteTokenId,
					},
					originalFileAbs: path.join(workDir, chunk.fileName),
					parsedOutputDirAbs: outDir,
					remoteFile: { name: chunk.fileName, dataId: `${ctx.doc.id}_p${chunk.startPage}-${chunk.endPage}` },
					updateJob: (patch) => {
						let persist = false;
						if (patch.remoteBatchId !== undefined) { chunk.remoteBatchId = patch.remoteBatchId; persist = true; }
						if (patch.remoteZipUrl !== undefined) { chunk.remoteZipUrl = patch.remoteZipUrl; persist = true; }
						if (patch.remoteTokenId !== undefined) { chunk.remoteTokenId = patch.remoteTokenId; persist = true; }
						if (patch.state && patch.state !== chunk.phase) { chunk.phase = patch.state; persist = true; }
						if (patch.progress !== undefined) chunk.progress = patch.progress;
						if (persist) savePlan(workDir, livePlan);
						reportOverall();
					},
				};
				try {
					await fsp.rm(outDir, { recursive: true, force: true });
					await deps.runChunk(chunkCtx);
					await validateChunkOutput(outDir, range);
					chunk.status = "extracted";
					chunk.phase = "extracted";
					chunk.progress = 100;
					chunk.attempts += attempt;
					savePlan(workDir, livePlan);
					reportOverall();
					return;
				} catch (err) {
					if (poolCtl.signal.aborted) throw err;
					const message = err instanceof Error ? err.message : String(err);
					chunk.error = message.slice(0, 400);
					if (deps.isFatal(err)) {
						chunk.status = "pending";
						savePlan(workDir, livePlan);
						throw err;
					}
					if (deps.needsReupload(err) || err instanceof ChunkIncompleteError) {
						chunk.remoteBatchId = null;
						chunk.remoteZipUrl = null;
					} else if (chunk.remoteZipUrl && attempt > 1) {
						// A stale/expired download URL: fall back to polling the batch for a fresh one.
						chunk.remoteZipUrl = null;
					}
					if (attempt >= maxAttempts) {
						chunk.status = "pending";
						chunk.attempts += attempt;
						savePlan(workDir, livePlan);
						failedChunk = chunk;
						throw err;
					}
					savePlan(workDir, livePlan);
					await sleep(Math.min(15_000, (ctx.pollIntervalMs ?? 2000) * attempt), poolCtl.signal);
				}
			}
		};

		const worker = async () => {
			while (!poolCtl.signal.aborted) {
				const chunk = pending[cursor++];
				if (!chunk) return;
				try {
					await runOne(chunk);
				} catch (err) {
					if (firstError === null && !poolCtl.signal.aborted) {
						firstError = err;
						poolCtl.abort(err);
					}
					return;
				}
			}
		};

		try {
			reportOverall();
			await Promise.all(Array.from({ length: Math.max(1, Math.min(deps.concurrency, pending.length)) }, () => worker()));
		} finally {
			ctx.signal.removeEventListener("abort", onParentAbort);
		}

		if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("Aborted");
		if (firstError !== null) {
			const done = livePlan.chunks.filter((c) => c.status === "extracted").length;
			const cause = firstError instanceof Error ? firstError.message : String(firstError);
			const where = failedChunk
				? `第 ${(failedChunk as ChunkRecord).startPage}-${(failedChunk as ChunkRecord).endPage} 页分片失败：`
				: "";
			const error = new Error(`${where}${cause}（已完成 ${done}/${total} 份并已保存，点击重试将只继续未完成的部分，不会重复消耗已完成分片的额度）`);
			if (deps.isFatal(firstError)) (error as Error & { fatal?: boolean }).fatal = true;
			throw error;
		}
	}

	// ── All pieces extracted: verify, then merge in original page order ──
	const incomplete = livePlan.chunks.filter((c) => c.status !== "extracted");
	if (incomplete.length > 0) {
		throw new Error(`仍有 ${incomplete.length} 份分片未完成（第 ${formatPageRanges(incomplete.flatMap((c) => Array.from({ length: c.pageCount }, (_, i) => c.startPage + i)))} 页），不会标记为整本完成`);
	}
	const partitionIssue = validateRangePartition(livePlan.chunks.map(toRange), livePlan.totalPages);
	if (partitionIssue) throw new Error(`分片页码范围不连续：${partitionIssue}`);

	ctx.updateJob({ state: "indexing", progress: 82, message: `分片全部解析完成，正在按原始页码顺序合并 ${total} 份结果…` });
	const report: MergeReport = await mergeChunkOutputs({
		chunks: livePlan.chunks.map((c) => ({ range: toRange(c), outDir: chunkOutDir(workDir, c.index) })),
		destDir: ctx.parsedOutputDirAbs,
		totalPages: livePlan.totalPages,
		signal: ctx.signal,
	});
	if (report.chunkCount !== total) throw new Error("合并校验失败：分片数量不一致");

	ctx.updateJob({
		state: "indexing",
		progress: 90,
		message: `已合并 ${total} 份结果（${livePlan.totalPages} 页）${report.needsReview.length ? `，${report.needsReview.length} 处待核验` : ""}`,
	});
	// Only now — with the merged result safely written — drop the temporary pieces.
	await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
	return true;
}
