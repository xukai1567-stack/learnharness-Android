/**
 * Pluggable Document Parser Provider architecture:
 * - `native`: LearnHarness built-in PDF / Markdown / text reader (local, no upload).
 * - `mineru-cloud`: Official MinerU v4 Cloud API (mineru.net) with streaming upload/download & resume.
 * - `mineru-custom`: Custom MinerU endpoint supporting BOTH `v4-compat` and self-hosted `mineru-api` (`/file_parse`).
 * - `mineru-zip`: Import an existing MinerU result ZIP directly (local, no upload).
 * - Extensible `DocumentParserRegistry` for future document parsing services.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { LIBRARY_DIR } from "../../../config.ts";
import {
	MINERU_CLOUD_BASE_URL,
	normalizeParserBaseUrl,
	type DocumentParseOptions,
	type LibraryDocument,
	type LibraryParseJob,
	type ParseJobState,
	type ParserProviderId,
	type ParserProviderInfo,
} from "../../core/library/index.ts";
import { readMineruAuth, type MineruTokenEntry } from "../../store/auth.ts";
import { openPdfBytes } from "../../agent/subagents/pdf-ops.ts";
import { streamResponseToFile } from "./disk.ts";
import { safeExtractZip } from "./safe-zip.ts";
import { markMineruTokenState, readLibraryParserSettings, readMineruTokenStates } from "./settings.ts";
import { runSplitParse } from "./split-runner.ts";
import {
	clampSplitConcurrency,
	clampSplitMaxPages,
	MINERU_MAX_BYTES_PER_FILE,
	mineruPageLimitExceeded,
} from "../../core/library/index.ts";

export interface ParseExecutionContext {
	job: LibraryParseJob;
	doc: LibraryDocument;
	originalFileAbs: string;
	parsedOutputDirAbs: string;
	tempDirAbs: string;
	/** Root directory of the active LibraryManager (used to scope token status persistence). */
	libraryRootDir?: string;
	signal: AbortSignal;
	fetcher: typeof fetch;
	/** Optional override for auth lookup (used in unit tests). */
	getAuth?: () => {
		token?: string;
		tokens?: MineruTokenEntry[];
		customToken?: string;
		customBaseUrl?: string;
	};
	/** Persist intermediate job state + remote IDs so restarts can resume seamlessly. */
	updateJob(patch: {
		state?: ParseJobState;
		progress?: number;
		message?: string;
		remoteBatchId?: string | null;
		remoteTaskId?: string | null;
		remoteZipUrl?: string | null;
		remoteTokenId?: string | null;
	}): void;
	/** Poll interval override for tests (ms). */
	pollIntervalMs?: number;
	/** Clock override for Beijing-date daily quota reset tests. */
	now?: () => Date;
	/** Internal: overrides the remote file name / data_id when a piece of a split textbook is uploaded. */
	remoteFile?: { name: string; dataId: string };
}

export interface DocumentParserProvider {
	readonly info: ParserProviderInfo;
	execute(ctx: ParseExecutionContext): Promise<void>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) { reject(signal.reason ?? new Error("Aborted")); return; }
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("Aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// ─── 1. LearnHarness Native Document Provider ─────────────────────────────────

export const nativeDocumentProvider: DocumentParserProvider = {
	info: {
		id: "native",
		name: "LearnHarness Native",
		description: "Local PDF/Markdown/Text extraction using LearnHarness built-in reader (zero cloud upload).",
		requiresCloudUpload: false,
		supportsRemoteResume: false,
	},
	async execute(ctx) {
		ctx.updateJob({ state: "parsing", progress: 15, message: "正在使用本地原生解析器读取文档…" });
		await fsp.mkdir(ctx.parsedOutputDirAbs, { recursive: true });
		const ext = path.extname(ctx.doc.originalFilename).toLowerCase();

		if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
			const text = await fsp.readFile(ctx.originalFileAbs, "utf8");
			await fsp.writeFile(path.join(ctx.parsedOutputDirAbs, "full.md"), text, "utf8");
			ctx.updateJob({ state: "indexing", progress: 80, message: "正在建立本地索引…" });
			return;
		}

		if (ext === ".pdf") {
			const bytes = await fsp.readFile(ctx.originalFileAbs);
			const { doc, task } = await openPdfBytes(new Uint8Array(bytes), ctx.signal);
			try {
				const totalPages = doc.numPages;
				const mdParts: string[] = [];
				const contentList: Array<{ type: string; text: string; page_idx: number }> = [];
				for (let p = 1; p <= totalPages; p++) {
					ctx.signal.throwIfAborted();
					const page = await doc.getPage(p);
					const tc = await page.getTextContent();
					const pageText = tc.items
						.map((it) => ("str" in it && typeof it.str === "string" ? it.str : ""))
						.join(" ")
						.replace(/\s+/g, " ")
						.trim();
					if (pageText) {
						mdParts.push(`<!-- page ${p} -->\n\n${pageText}`);
						contentList.push({ type: "text", text: pageText, page_idx: p - 1 });
					}
					if (p % 10 === 0 || p === totalPages) {
						const pct = 15 + Math.round((p / Math.max(1, totalPages)) * 65);
						ctx.updateJob({ state: "parsing", progress: pct, message: `本地解析第 ${p}/${totalPages} 页…` });
					}
				}
				await fsp.writeFile(path.join(ctx.parsedOutputDirAbs, "full.md"), mdParts.join("\n\n"), "utf8");
				await fsp.writeFile(
					path.join(ctx.parsedOutputDirAbs, "native_content_list.json"),
					JSON.stringify(contentList),
					"utf8",
				);
			} finally {
				await task.destroy();
			}
			ctx.updateJob({ state: "indexing", progress: 85, message: "正在建立章节与全文索引…" });
			return;
		}

		throw new Error(`LearnHarness Native parser does not support "${ext || "unknown"}" files. Use MinerU or import a MinerU ZIP.`);
	},
};

// ─── Shared MinerU v4 Cloud / v4-Compat Flow ──────────────────────────────────

export type MinerUTokenIssueKind = "quota" | "invalid";

export class MinerUTokenIssueError extends Error {
	constructor(
		readonly issueKind: MinerUTokenIssueKind,
		readonly apiCode: string | number | undefined,
		message: string,
	) {
		super(message);
		this.name = "MinerUTokenIssueError";
	}
}

const QUOTA_ERROR_CODES = new Set<string>(["-60018", "-60019"]);
const INVALID_TOKEN_CODES = new Set<string>(["A0202", "A0211"]);
const QUOTA_MESSAGE_RE = /每日解析|任务数量已达上限|明日再来|额度不足|额度已用尽|daily\s*(quota|limit)|quota\s*(exhausted|exceeded)|too many requests/i;
const INVALID_TOKEN_RE = /token\s*(expired|error|invalid)|invalid\s*token|token\s*(过期|无效|错误)|鉴权失败|用户认证失败|unauthorized/i;

export function classifyMineruV4Failure(input: {
	httpStatus?: number;
	apiCode?: string | number;
	message?: string;
}): MinerUTokenIssueKind | null {
	const codeStr = input.apiCode !== undefined && input.apiCode !== null ? String(input.apiCode).trim() : "";
	const msg = input.message ?? "";

	if (QUOTA_ERROR_CODES.has(codeStr) || input.httpStatus === 429 || QUOTA_MESSAGE_RE.test(msg)) {
		return "quota";
	}
	if (
		INVALID_TOKEN_CODES.has(codeStr.toUpperCase())
		|| input.httpStatus === 401
		|| input.httpStatus === 403
		|| INVALID_TOKEN_RE.test(msg)
	) {
		return "invalid";
	}
	return null;
}

function maybeExtractApiCodeAndMsg(detail: string): { code?: string | number; msg?: string } {
	try {
		const parsed = JSON.parse(detail) as { code?: unknown; msg?: unknown; message?: unknown };
		const code = typeof parsed.code === "number" || typeof parsed.code === "string" ? parsed.code : undefined;
		const msg = typeof parsed.msg === "string"
			? parsed.msg
			: typeof parsed.message === "string"
				? parsed.message
				: undefined;
		return { code, msg };
	} catch {
		return {};
	}
}

function throwClassifiedIfRequested(
	throwTokenIssue: boolean,
	input: { httpStatus?: number; apiCode?: string | number; message: string },
): void {
	if (throwTokenIssue) {
		const kind = classifyMineruV4Failure({
			httpStatus: input.httpStatus,
			apiCode: input.apiCode,
			message: input.message,
		});
		if (kind) {
			throw new MinerUTokenIssueError(kind, input.apiCode, input.message);
		}
	}
}

async function executeMinerUV4Flow(
	ctx: ParseExecutionContext,
	baseUrl: string,
	token: string | undefined,
	flowOpts?: { throwTokenIssueError?: boolean },
): Promise<void> {
	const detectTokenIssue = Boolean(flowOpts?.throwTokenIssueError);
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (token) headers["Authorization"] = `Bearer ${token}`;

	let batchId = ctx.job.remoteBatchId;
	let zipUrl = ctx.job.remoteZipUrl;

	// Step A: Upload file if no remoteBatchId is persisted yet.
	if (!batchId && !zipUrl) {
		ctx.updateJob({ state: "uploading", progress: 5, message: "正在申请 MinerU 上传通道…" });
		const opts: DocumentParseOptions = ctx.job.options;
		const reqBody = {
			enable_formula: opts.enableFormula ?? true,
			enable_table: opts.enableTable ?? true,
			language: opts.language || "ch",
			model_version: opts.modelVersion || "vlm",
			files: [
				{
					name: ctx.remoteFile?.name ?? ctx.doc.originalFilename,
					is_ocr: Boolean(opts.isOcr),
					data_id: ctx.remoteFile?.dataId ?? ctx.doc.id,
				},
			],
		};

		const initRes = await ctx.fetcher(`${baseUrl}/api/v4/file-urls/batch`, {
			method: "POST",
			headers,
			body: JSON.stringify(reqBody),
			signal: ctx.signal,
		});
		if (!initRes.ok) {
			const detail = await initRes.text().catch(() => "");
			const extracted = maybeExtractApiCodeAndMsg(detail);
			const errMsg = `MinerU batch init failed (${initRes.status}): ${(extracted.msg ?? detail).slice(0, 300)}`;
			throwClassifiedIfRequested(detectTokenIssue, {
				httpStatus: initRes.status,
				apiCode: extracted.code,
				message: errMsg,
			});
			throw new Error(errMsg);
		}
		const initJson = (await initRes.json()) as {
			code?: number | string;
			msg?: string;
			data?: { batch_id?: string; file_urls?: string[] };
		};
		if (initJson.code !== undefined && initJson.code !== 0 && initJson.code !== "0") {
			const errMsg = `MinerU API error (${initJson.code}): ${initJson.msg ?? "request rejected"}`;
			throwClassifiedIfRequested(detectTokenIssue, {
				apiCode: initJson.code,
				message: errMsg,
			});
			throw new Error(errMsg);
		}
		batchId = initJson.data?.batch_id ?? null;
		const uploadUrl = initJson.data?.file_urls?.[0];
		if (!batchId || !uploadUrl) {
			throw new Error("MinerU API did not return batch_id or presigned upload URL");
		}

		// Do NOT persist remoteBatchId before PUT succeeds; otherwise an interrupted
		// upload would resume into polling an unuploaded batch forever.
		ctx.updateJob({
			state: "uploading",
			progress: 12,
			message: "正在流式上传文档到 MinerU…",
		});

		const stat = await fsp.stat(ctx.originalFileAbs);
		const fileStream = fs.createReadStream(ctx.originalFileAbs, { highWaterMark: 256 * 1024 });
		// MinerU v4 presigned URLs require PUT without Content-Type header.
		const uploadInit: RequestInit & { duplex: "half" } = {
			method: "PUT",
			headers: { "Content-Length": String(stat.size) },
			body: fileStream as unknown as BodyInit,
			duplex: "half",
			signal: ctx.signal,
		};
		const putRes = await ctx.fetcher(uploadUrl, uploadInit);
		if (!putRes.ok) {
			const detail = await putRes.text().catch(() => "");
			throw new Error(`MinerU file upload failed (${putRes.status}): ${detail.slice(0, 200)}`);
		}
		ctx.updateJob({
			state: "queued_parse",
			progress: 25,
			message: "文件已上传，等待 MinerU 队列解析…",
			remoteBatchId: batchId,
		});
	}

	// Step B: Poll batch status until done (resumes seamlessly after app restart!).
	if (!zipUrl) {
		if (!batchId) throw new Error("Missing MinerU batch_id for polling");
		const baseInterval = ctx.pollIntervalMs ?? 3000;
		let consecutiveTransientErrors = 0;

		for (;;) {
			ctx.signal.throwIfAborted();
			let statusRes: Response;
			try {
				statusRes = await ctx.fetcher(
					`${baseUrl}/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`,
					{ method: "GET", headers, signal: ctx.signal },
				);
			} catch (err) {
				if (ctx.signal.aborted) throw err;
				consecutiveTransientErrors++;
				if (consecutiveTransientErrors >= 5) throw err;
				await sleep(Math.min(15_000, baseInterval * consecutiveTransientErrors), ctx.signal);
				continue;
			}
			if (!statusRes.ok) {
				const detail = await statusRes.text().catch(() => "");
				const extracted = maybeExtractApiCodeAndMsg(detail);
				const errMsg = `MinerU status poll failed (${statusRes.status}): ${(extracted.msg ?? detail).slice(0, 200)}`;
				throwClassifiedIfRequested(detectTokenIssue, {
					httpStatus: statusRes.status,
					apiCode: extracted.code,
					message: errMsg,
				});
				throw new Error(errMsg);
			}
			consecutiveTransientErrors = 0;
			const statusJson = (await statusRes.json()) as {
				code?: number | string;
				msg?: string;
				data?: {
					extract_result?: Array<{
						file_name?: string;
						state?: string;
						err_msg?: string;
						full_zip_url?: string;
						extract_progress?: { extracted_pages?: number; total_pages?: number };
					}>;
				};
			};
			if (statusJson.code !== undefined && statusJson.code !== 0 && statusJson.code !== "0") {
				const errMsg = `MinerU poll error (${statusJson.code}): ${statusJson.msg ?? "unknown"}`;
				throwClassifiedIfRequested(detectTokenIssue, {
					apiCode: statusJson.code,
					message: errMsg,
				});
				throw new Error(errMsg);
			}
			const item = statusJson.data?.extract_result?.[0];
			if (!item) {
				await sleep(baseInterval, ctx.signal);
				continue;
			}
			const state = String(item.state ?? "").toLowerCase();
			if (state === "done" || state === "completed") {
				if (!item.full_zip_url) throw new Error("MinerU reported done without full_zip_url");
				zipUrl = item.full_zip_url;
				ctx.updateJob({
					state: "downloading",
					progress: 75,
					message: "解析完成，正在流式下载结果包…",
					remoteZipUrl: zipUrl,
				});
				break;
			}
			if (state === "failed" || state === "error") {
				const errMsg = `MinerU parse failed: ${item.err_msg || "remote parser error"}`;
				throwClassifiedIfRequested(detectTokenIssue, {
					message: item.err_msg || errMsg,
				});
				throw new Error(errMsg);
			}
			if (state === "running" || state === "converting" || state === "processing") {
				const ep = item.extract_progress;
				let pct = 40;
				let msg = "MinerU 正在解析文档…";
				if (ep?.total_pages && ep.total_pages > 0) {
					const done = Math.min(ep.total_pages, ep.extracted_pages ?? 0);
					pct = 30 + Math.round((done / ep.total_pages) * 42);
					msg = `MinerU 正在解析第 ${done}/${ep.total_pages} 页…`;
				}
				ctx.updateJob({ state: "parsing", progress: pct, message: msg });
			} else {
				ctx.updateJob({ state: "queued_parse", progress: 28, message: `等待 MinerU 解析 (${state || "pending"})…` });
			}
			await sleep(baseInterval, ctx.signal);
		}
	}

	// Step C: Stream-download result ZIP & safely extract to parsedOutputDirAbs.
	const tmpZip = path.join(ctx.tempDirAbs, `${ctx.job.id}.zip`);
	try {
		const dlRes = await ctx.fetcher(zipUrl, { method: "GET", signal: ctx.signal });
		await streamResponseToFile(dlRes, tmpZip, {
			signal: ctx.signal,
			onProgress(downloaded, total) {
				if (total && total > 0) {
					const pct = 75 + Math.round((downloaded / total) * 12);
					ctx.updateJob({ state: "downloading", progress: pct, message: "正在流式下载解析结果 ZIP…" });
				}
			},
		});
		ctx.updateJob({ state: "indexing", progress: 88, message: "正在安全解压并校验结果包…" });
		await safeExtractZip(tmpZip, ctx.parsedOutputDirAbs, { signal: ctx.signal });
	} finally {
		await fsp.rm(tmpZip, { force: true }).catch(() => {});
	}
}

// ─── 2. Official MinerU Cloud v4 Provider (Multi-Token Priority Failover) ─────

function resolveConfiguredCloudTokens(auth: {
	token?: string;
	tokens?: MineruTokenEntry[];
}): MineruTokenEntry[] {
	if (auth.tokens && auth.tokens.length > 0) return auth.tokens;
	if (auth.token) return [{ id: "default", label: "默认 Token", token: auth.token }];
	return [];
}

function clearJobBatchForFailover(ctx: ParseExecutionContext): void {
	ctx.job.remoteBatchId = null;
	ctx.job.remoteTaskId = null;
	ctx.job.remoteZipUrl = null;
	ctx.job.remoteTokenId = null;
	ctx.updateJob({
		remoteBatchId: null,
		remoteTaskId: null,
		remoteZipUrl: null,
		remoteTokenId: null,
	});
}

/** Raised when every configured token is exhausted/invalid: retrying other pieces is pointless. */
export class MinerUAllTokensUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MinerUAllTokensUnavailableError";
	}
}

/** One file (or one piece of a split textbook) through the multi-token failover flow. */
async function executeCloudWithFailover(ctx: ParseExecutionContext): Promise<void> {
		// If remoteZipUrl is already ready, download directly without consuming token quota.
		if (ctx.job.remoteZipUrl) {
			await executeMinerUV4Flow(ctx, MINERU_CLOUD_BASE_URL, undefined);
			return;
		}

		const auth = ctx.getAuth ? ctx.getAuth() : readMineruAuth();
		const configured = resolveConfiguredCloudTokens(auth);
		if (configured.length === 0) {
			throw new Error("未配置 MinerU API Token，请先在设置中填写后再解析。");
		}

		const stateRoot = ctx.libraryRootDir ?? LIBRARY_DIR;
		const now = () => (ctx.now ? ctx.now() : new Date());
		const triedIds = new Set<string>();

		// Step 1: When resuming an existing remoteBatchId, stay pinned to the creating token first.
		if (ctx.job.remoteBatchId) {
			const pinned = (ctx.job.remoteTokenId
				? configured.find(t => t.id === ctx.job.remoteTokenId)
				: undefined) ?? configured[0]!;
			triedIds.add(pinned.id);
			if (!ctx.job.remoteTokenId) {
				ctx.job.remoteTokenId = pinned.id;
				ctx.updateJob({ remoteTokenId: pinned.id });
			}
			try {
				await executeMinerUV4Flow(ctx, MINERU_CLOUD_BASE_URL, pinned.token, { throwTokenIssueError: true });
				return;
			} catch (err) {
				if (!(err instanceof MinerUTokenIssueError)) throw err;
				markMineruTokenState(
					pinned.id,
					{ status: err.issueKind === "quota" ? "exhausted" : "invalid", lastError: err.message },
					stateRoot,
					now(),
				);
				clearJobBatchForFailover(ctx);
				ctx.updateJob({
					state: "queued_upload",
					progress: 4,
					message: `${pinned.label || "原 Token"} ${err.issueKind === "quota" ? "已达日上限" : "已失效"}，正在切换到备用 Token 重传…`,
				});
			}
		}

		// Step 2: Priority failover over currently active tokens (index 0 -> 1 -> 2 ...).
		const currentStates = readMineruTokenStates(stateRoot, now());
		const candidates = configured.filter((entry) => {
			if (triedIds.has(entry.id)) return false;
			const st = currentStates[entry.id];
			return !st || st.status === "active";
		});

		if (candidates.length === 0) {
			throw new MinerUAllTokensUnavailableError("所有 MinerU Token 今日额度已用尽（北京时间 00:00 自动恢复）或已失效，请在「解析设置」中添加备用 Token 或重置状态。");
		}

		let lastTokenErr: MinerUTokenIssueError | null = null;
		for (let i = 0; i < candidates.length; i++) {
			ctx.signal.throwIfAborted();
			const cand = candidates[i]!;
			// Re-check persisted state in case a concurrent worker already exhausted this token.
			const latestStates = readMineruTokenStates(stateRoot, now());
			const liveStatus = latestStates[cand.id]?.status;
			if (liveStatus === "exhausted" || liveStatus === "invalid") {
				continue;
			}

			const idxLabel = cand.label || `Token #${configured.indexOf(cand) + 1}`;
			ctx.job.remoteTokenId = cand.id;
			ctx.updateJob({
				remoteTokenId: cand.id,
				...(configured.length > 1
					? { message: `正在使用「${idxLabel}」连接 MinerU…` }
					: {}),
			});

			try {
				await executeMinerUV4Flow(ctx, MINERU_CLOUD_BASE_URL, cand.token, { throwTokenIssueError: true });
				return;
			} catch (err) {
				if (!(err instanceof MinerUTokenIssueError)) throw err;
				lastTokenErr = err;
				markMineruTokenState(
					cand.id,
					{ status: err.issueKind === "quota" ? "exhausted" : "invalid", lastError: err.message },
					stateRoot,
					now(),
				);
				clearJobBatchForFailover(ctx);

				const hasRemaining = candidates.slice(i + 1).some((nextCand) => {
					const st = readMineruTokenStates(stateRoot, now())[nextCand.id]?.status;
					return !st || st === "active";
				});
				if (hasRemaining) {
					ctx.updateJob({
						state: "queued_upload",
						progress: 4,
						message: `「${idxLabel}」${err.issueKind === "quota" ? "今日额度已用尽" : "已过期或无效"}，自动切换至下一个备用 Token…`,
					});
					continue;
				}
			}
		}

		throw new MinerUAllTokensUnavailableError(
			`所有 MinerU Token 今日额度已用尽或已失效（${lastTokenErr?.message ?? "无可用 Token"}），北京时间次日 00:00 将自动恢复。`,
		);
}

export const mineruCloudV4Provider: DocumentParserProvider = {
	info: {
		id: "mineru-cloud",
		name: "MinerU 官方云端 API (v4)",
		description: "使用 mineru.net 官方精准解析 API（支持公式、表格、OCR、超大教材自动拆分合并、多 Token 自动顺延与断点恢复）。",
		requiresCloudUpload: true,
		supportsRemoteResume: true,
	},
	async execute(ctx) {
		const opts = ctx.job.options;
		const defaults = readLibraryParserSettings(ctx.libraryRootDir ?? LIBRARY_DIR);
		try {
			const handled = await runSplitParse(ctx, {
				runChunk: executeCloudWithFailover,
				isFatal: (err) => err instanceof MinerUAllTokensUnavailableError,
				needsReupload: (err) => err instanceof Error && /^MinerU parse failed|^MinerU .*batch.*not found/i.test(err.message),
				maxPages: clampSplitMaxPages(opts.splitMaxPages ?? defaults.splitMaxPages),
				maxBytes: MINERU_MAX_BYTES_PER_FILE,
				concurrency: clampSplitConcurrency(opts.splitConcurrency ?? defaults.splitConcurrency),
			});
			if (handled) return;
			if (
				(ctx.doc.mimeType === "application/pdf" || ctx.doc.originalFilename.toLowerCase().endsWith(".pdf")) &&
				ctx.doc.sizeBytes > MINERU_MAX_BYTES_PER_FILE
			) {
				const mb = Math.round(ctx.doc.sizeBytes / (1024 * 1024));
				const limitMb = Math.round(MINERU_MAX_BYTES_PER_FILE / (1024 * 1024));
				throw new Error(`PDF 体积（${mb} MB）超过 MinerU 单文件上限（${limitMb} MB），请先在本地拆分或压缩后再导入。`);
			}
			await executeCloudWithFailover(ctx);
		} catch (err) {
			if (err instanceof Error && mineruPageLimitExceeded(err.message) && !ctx.remoteFile) {
				throw new Error(`${err.message}（本机未能自动拆分该 PDF：可能因文件已加密、损坏或设备内存不足。请先解除加密或用其他工具拆分后再导入）`);
			}
			throw err;
		}
	},
};

// ─── 3. Custom MinerU Server Provider (v4-compat & self-hosted /file_parse) ──

async function executeSelfHostedFileParse(
	ctx: ParseExecutionContext,
	baseUrl: string,
	token: string | undefined,
): Promise<void> {
	ctx.updateJob({ state: "uploading", progress: 15, message: "正在上传到自定义 MinerU 服务端 (/file_parse)…" });
	const opts = ctx.job.options;
	const form = new FormData();
	// Read file via Blob stream / file handle for multipart upload
	const fileBuf = await fsp.readFile(ctx.originalFileAbs);
	form.append("files", new Blob([fileBuf], { type: ctx.doc.mimeType }), ctx.doc.originalFilename);
	form.append("return_md", "true");
	form.append("return_content_list", "true");
	form.append("return_images", "true");
	form.append("formula_enable", String(opts.enableFormula ?? true));
	form.append("table_enable", String(opts.enableTable ?? true));
	form.append("parse_method", opts.isOcr ? "ocr" : "auto");
	if (opts.language) form.append("lang_list", opts.language);

	const headers: Record<string, string> = {};
	if (token) headers["Authorization"] = `Bearer ${token}`;

	ctx.updateJob({ state: "parsing", progress: 40, message: "自定义 MinerU 服务端正在解析…" });
	const res = await ctx.fetcher(`${baseUrl}/file_parse`, {
		method: "POST",
		headers,
		body: form,
		signal: ctx.signal,
	});
	if (!res.ok) {
		const detail = await res.text().catch(() => "");
		throw new Error(`Custom MinerU /file_parse failed (${res.status}): ${detail.slice(0, 300)}`);
	}

	const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
	if (contentType.includes("application/zip") || contentType.includes("application/octet-stream")) {
		const tmpZip = path.join(ctx.tempDirAbs, `${ctx.job.id}.zip`);
		try {
			ctx.updateJob({ state: "downloading", progress: 78, message: "正在下载解析结果 ZIP…" });
			await streamResponseToFile(res, tmpZip, { signal: ctx.signal });
			ctx.updateJob({ state: "indexing", progress: 88, message: "正在安全解压结果包…" });
			await safeExtractZip(tmpZip, ctx.parsedOutputDirAbs, { signal: ctx.signal });
		} finally {
			await fsp.rm(tmpZip, { force: true }).catch(() => {});
		}
		return;
	}

	// JSON response format from self-hosted `mineru-api`
	const payload = (await res.json()) as {
		results?: Record<string, {
			md_content?: string;
			content_list?: unknown;
			images?: Record<string, string>;
		}>;
		md_content?: string;
		content_list?: unknown;
		images?: Record<string, string>;
	};
	const firstResult = payload.results ? Object.values(payload.results)[0] : payload;
	if (!firstResult || typeof firstResult.md_content !== "string") {
		throw new Error("Custom MinerU /file_parse returned unexpected JSON structure (missing md_content)");
	}
	await fsp.mkdir(ctx.parsedOutputDirAbs, { recursive: true });
	await fsp.writeFile(path.join(ctx.parsedOutputDirAbs, "full.md"), firstResult.md_content, "utf8");
	if (firstResult.content_list !== undefined) {
		const clStr = typeof firstResult.content_list === "string"
			? firstResult.content_list
			: JSON.stringify(firstResult.content_list);
		await fsp.writeFile(path.join(ctx.parsedOutputDirAbs, "content_list.json"), clStr, "utf8");
	}
	if (firstResult.images && typeof firstResult.images === "object") {
		const imgDir = path.join(ctx.parsedOutputDirAbs, "images");
		await fsp.mkdir(imgDir, { recursive: true });
		for (const [imgName, b64Raw] of Object.entries(firstResult.images)) {
			if (typeof b64Raw !== "string") continue;
			const safeBase = path.basename(imgName);
			if (!safeBase || safeBase === "." || safeBase === "..") continue;
			const commaIdx = b64Raw.indexOf(",");
			const cleanB64 = commaIdx >= 0 ? b64Raw.slice(commaIdx + 1) : b64Raw;
			await fsp.writeFile(path.join(imgDir, safeBase), Buffer.from(cleanB64, "base64"));
		}
	}
	ctx.updateJob({ state: "indexing", progress: 88, message: "正在建立索引…" });
}

export const mineruCustomServerProvider: DocumentParserProvider = {
	info: {
		id: "mineru-custom",
		name: "自定义 MinerU 服务端",
		description: "连接自建 MinerU API（/file_parse）或兼容 v4 协议的中转服务地址。",
		requiresCloudUpload: true,
		supportsRemoteResume: true,
	},
	async execute(ctx) {
		const baseUrl = normalizeParserBaseUrl(ctx.job.options.customBaseUrl ?? "");
		if (!baseUrl) {
			throw new Error("未配置自定义 MinerU 服务地址，请先在设置中填写。");
		}
		const auth = ctx.getAuth ? ctx.getAuth() : readMineruAuth();
		// Only send customToken if it is bound to this exact baseUrl (or if baseUrl matches).
		const token = auth.customBaseUrl && normalizeParserBaseUrl(auth.customBaseUrl) === baseUrl
			? auth.customToken
			: undefined;

		if ((ctx.job.options.customProtocol ?? "v4-compat") === "mineru-api") {
			await executeSelfHostedFileParse(ctx, baseUrl, token);
		} else {
			const opts = ctx.job.options;
			const defaults = readLibraryParserSettings(ctx.libraryRootDir ?? LIBRARY_DIR);
			const handled = await runSplitParse(ctx, {
				runChunk: (chunkCtx) => executeMinerUV4Flow(chunkCtx, baseUrl, token),
				isFatal: (err) => err instanceof MinerUAllTokensUnavailableError,
				needsReupload: (err) => err instanceof Error && /^MinerU parse failed|^MinerU .*batch.*not found/i.test(err.message),
				maxPages: clampSplitMaxPages(opts.splitMaxPages ?? defaults.splitMaxPages),
				maxBytes: MINERU_MAX_BYTES_PER_FILE,
				concurrency: clampSplitConcurrency(opts.splitConcurrency ?? defaults.splitConcurrency),
			});
			if (!handled) {
				if (
					(ctx.doc.mimeType === "application/pdf" || ctx.doc.originalFilename.toLowerCase().endsWith(".pdf")) &&
					ctx.doc.sizeBytes > MINERU_MAX_BYTES_PER_FILE
				) {
					const mb = Math.round(ctx.doc.sizeBytes / (1024 * 1024));
					const limitMb = Math.round(MINERU_MAX_BYTES_PER_FILE / (1024 * 1024));
					throw new Error(`PDF 体积（${mb} MB）超过 MinerU 单文件上限（${limitMb} MB），请先在本地拆分或压缩后再导入。`);
				}
				await executeMinerUV4Flow(ctx, baseUrl, token);
			}
		}
	},
};

// ─── 4. Local MinerU ZIP Import Provider ──────────────────────────────────────

export const mineruZipImportProvider: DocumentParserProvider = {
	info: {
		id: "mineru-zip",
		name: "导入已有 MinerU ZIP",
		description: "直接安全解压并索引本地已有的 MinerU 解析结果 ZIP 包（不上传云端）。",
		requiresCloudUpload: false,
		supportsRemoteResume: false,
	},
	async execute(ctx) {
		ctx.updateJob({ state: "indexing", progress: 40, message: "正在安全解压本地 MinerU ZIP…" });
		await safeExtractZip(ctx.originalFileAbs, ctx.parsedOutputDirAbs, { signal: ctx.signal });
		ctx.updateJob({ state: "indexing", progress: 85, message: "正在建立章节、页码与插图索引…" });
	},
};

// ─── Extensible Provider Registry ─────────────────────────────────────────────

export class DocumentParserRegistry {
	private readonly providers = new Map<ParserProviderId, DocumentParserProvider>();

	constructor() {
		this.register(nativeDocumentProvider);
		this.register(mineruCloudV4Provider);
		this.register(mineruCustomServerProvider);
		this.register(mineruZipImportProvider);
	}

	register(provider: DocumentParserProvider): void {
		this.providers.set(provider.info.id, provider);
	}

	get(id: ParserProviderId): DocumentParserProvider | undefined {
		return this.providers.get(id);
	}

	list(): ParserProviderInfo[] {
		return [...this.providers.values()].map(p => p.info);
	}
}
