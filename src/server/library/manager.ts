/**
 * High-level orchestrator for the Course Library:
 * - Streaming file import with SHA-256 integrity & disk-space verification
 * - SHA-256 + parse-options cache deduplication
 * - Mandatory privacy-consent enforcement before any remote/cloud upload
 * - Persistent, restart-resumable parse job queue with cancel/retry/cleanup
 * - Safe document/section/page/figure read APIs for UI and Agent tools
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LIBRARY_DIR } from "../../../config.ts";
import {
	computeDocumentCacheKey,
	inferLibraryMimeType,
	resolveParserEndpoint,
	sanitizeFilename,
	sanitizeFolderPath,
	validateSafeRelativePath,
	type DocumentParseOptions,
	type LibraryDocument,
	type LibraryDocumentSourceMeta,
	type LibraryParseJob,
} from "../../core/library/index.ts";
import type { MineruTokenEntry } from "../../store/auth.ts";
import { LibraryStore } from "../../store/library.ts";
import { hashFileSha256, resolveLibraryPath, streamCopyWithSha256 } from "./disk.ts";
import { indexParsedDirectory } from "./indexer.ts";
import { DocumentParserRegistry } from "./provider.ts";
import { computeLibraryStorage, hasActiveJobs, type LibraryStorageStats } from "./storage.ts";

export interface LibraryStorageSummary extends LibraryStorageStats {
	parsedOriginalCount: number;
	parsedOriginalBytes: number;
}

export interface PurgeParsedOriginalResult {
	purged: boolean;
	freedBytes: number;
	reason?: string;
}

export interface PurgeAllParsedOriginalsResult {
	purgedCount: number;
	freedBytes: number;
	docIds: string[];
}

export class PrivacyConsentRequiredError extends Error {
	constructor(
		readonly provider: string,
		readonly endpoint: string | null,
		readonly documentTitle: string,
	) {
		super(
			`Cloud parsing requires explicit user consent before uploading "${documentTitle}"`
			+ (endpoint ? ` to ${endpoint}` : "") + ".",
		);
		this.name = "PrivacyConsentRequiredError";
	}
}

export interface LibraryManagerOptions {
	rootDir?: string;
	fetcher?: typeof fetch;
	getAuth?: () => {
		token?: string;
		tokens?: MineruTokenEntry[];
		customToken?: string;
		customBaseUrl?: string;
	};
	pollIntervalMs?: number;
	maxConcurrency?: number;
	minFreeReserveBytes?: number;
}

export class LibraryManager {
	readonly rootDir: string;
	readonly store: LibraryStore;
	readonly registry: DocumentParserRegistry;
	private readonly fetcher: typeof fetch;
	private readonly getAuth?: LibraryManagerOptions["getAuth"];
	private readonly pollIntervalMs?: number;
	private readonly maxConcurrency: number;
	private readonly minFreeReserveBytes?: number;

	private readonly activeControllers = new Map<string, AbortController>();
	private readonly pendingQueue: string[] = [];
	private runningCount = 0;
	private closed = false;

	constructor(opts?: LibraryManagerOptions) {
		this.rootDir = path.resolve(opts?.rootDir ?? LIBRARY_DIR);
		this.store = new LibraryStore(this.rootDir);
		this.registry = new DocumentParserRegistry();
		this.fetcher = opts?.fetcher ?? fetch;
		this.getAuth = opts?.getAuth;
		this.pollIntervalMs = opts?.pollIntervalMs;
		this.maxConcurrency = Math.max(1, opts?.maxConcurrency ?? 2);
		this.minFreeReserveBytes = opts?.minFreeReserveBytes;
	}

	close(): void {
		this.closed = true;
		for (const ctrl of this.activeControllers.values()) {
			ctrl.abort(new Error("LibraryManager closing"));
		}
		this.activeControllers.clear();
		this.pendingQueue.length = 0;
		this.store.close();
	}

	// ─── Import ────────────────────────────────────────────────────────────────

	async importFileFromPath(input: {
		sourcePath: string;
		originalFilename?: string;
		courseId?: string | null;
		folder?: string;
		title?: string;
		sourceMeta?: LibraryDocumentSourceMeta;
		signal?: AbortSignal;
	}): Promise<{ document: LibraryDocument; deduplicated: boolean }> {
		const rawName = input.originalFilename ?? path.basename(input.sourcePath);
		const safeName = sanitizeFilename(rawName);
		const docId = `doc_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const relPath = `originals/${docId}/${safeName}`;
		const dstAbs = resolveLibraryPath(this.rootDir, relPath);

		const { sha256, sizeBytes } = await streamCopyWithSha256(input.sourcePath, dstAbs, {
			signal: input.signal,
			minFreeReserveBytes: this.minFreeReserveBytes,
		});

		const courseId = input.courseId ?? null;
		const folder = sanitizeFolderPath(input.folder);
		const title = (input.title?.trim() || path.parse(safeName).name || safeName).slice(0, 240);
		const mimeType = inferLibraryMimeType(safeName);

		const doc = this.store.createDocument({
			id: docId,
			courseId,
			folder,
			title,
			originalFilename: safeName,
			mimeType,
			sizeBytes,
			sha256,
			originalRelPath: relPath,
			sourceMeta: {
				origin: input.sourceMeta?.origin ?? "upload",
				relativeSourcePath: input.sourceMeta?.relativeSourcePath,
				importedFromZip: input.sourceMeta?.importedFromZip,
				logicalUri: `lh-doc://${docId}`,
			},
		});
		// Re-importing a book manually clears prior local exclusion or deletion tombstones.
		this.store.clearDocLocallyExcluded(sha256);
		this.store.clearDocDeletedTombstone(sha256);

		return { document: doc, deduplicated: false };
	}

	// ─── Parse Queue & Caching ─────────────────────────────────────────────────

	async enqueueParse(input: {
		docId: string;
		options: DocumentParseOptions;
		userConsented?: boolean;
		forceReparse?: boolean;
	}): Promise<{ job: LibraryParseJob; cacheHit: boolean }> {
		const doc = this.store.getDocument(input.docId);
		if (!doc) throw new Error(`Document not found: ${input.docId}`);

		const provider = this.registry.get(input.options.provider);
		if (!provider) throw new Error(`Unknown document parser provider: ${input.options.provider}`);

		// Strict privacy gate: never upload private documents to cloud/remote without explicit consent.
		if (provider.info.requiresCloudUpload && !input.userConsented) {
			throw new PrivacyConsentRequiredError(
				provider.info.id,
				resolveParserEndpoint(input.options),
				doc.title,
			);
		}

		const cacheKey = computeDocumentCacheKey(doc.sha256, input.options);

		// Cache hit check (SHA-256 + parse params).
		if (!input.forceReparse) {
			const cached = this.store.findCachedDocument(doc.sha256, cacheKey);
			if (cached && cached.parsedDirRelPath) {
				const cachedDirAbs = resolveLibraryPath(this.rootDir, cached.parsedDirRelPath);
				if (fs.existsSync(cachedDirAbs)) {
					const origAbs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
		if (!fs.existsSync(origAbs)) {
			throw new Error("原文件已被清理，无法重新解析，请重新导入原文件");
		}

		const job = this.store.createJob({
						docId: doc.id,
						provider: input.options.provider,
						options: input.options,
						cacheKey,
						userConsented: Boolean(input.userConsented),
						initialState: "indexing",
						message: "命中相同文件与参数缓存，直接复用解析结果…",
					});
					try {
						if (cached.id !== doc.id) {
							const targetRel = `parsed/${doc.id}/${job.id}`;
							const targetAbs = resolveLibraryPath(this.rootDir, targetRel);
							await fsp.mkdir(path.dirname(targetAbs), { recursive: true });
							await fsp.cp(cachedDirAbs, targetAbs, { recursive: true });
							const indexed = await indexParsedDirectory({
								libraryRoot: this.rootDir,
								docId: doc.id,
								parsedDirAbs: targetAbs,
							});
							this.store.replaceDocumentIndex(doc.id, {
								provider: input.options.provider,
								cacheKey,
								parsedDirRelPath: targetRel,
								...indexed,
							});
						}
						const completed = this.store.updateJob(job.id, {
							state: "completed",
							progress: 100,
							message: "已命中解析缓存（无需重复解析）",
						})!;
						return { job: completed, cacheHit: true };
					} catch {
						// If cached copy fails for any reason, fall through to fresh parse.
						this.store.updateJob(job.id, { state: "failed", error: "Cache reuse failed" });
					}
				}
			}
		}

		const origAbs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
		if (!fs.existsSync(origAbs)) {
			throw new Error("原文件已被清理，无法重新解析，请重新导入原文件");
		}

		const job = this.store.createJob({
			docId: doc.id,
			provider: input.options.provider,
			options: input.options,
			cacheKey,
			userConsented: Boolean(input.userConsented),
			initialState: provider.info.requiresCloudUpload ? "queued_upload" : "queued_parse",
			message: provider.info.requiresCloudUpload ? "等待上传…" : "等待解析…",
		});

		this.store.updateDocument(doc.id, { parseStatus: "queued" });
		this.scheduleJob(job.id);
		return { job, cacheHit: false };
	}

	/**
	 * Scan `originals/<docId>/` and `parsed/<docId>/<jobId>/` on disk and
	 * automatically recover any documents missing from `library.db` (e.g. after
	 * an abrupt Android SIGKILL during an APK upgrade). Re-indexes existing
	 * MinerU parsed outputs locally with zero cloud calls.
	 */
	async reconcileOrphanedDocumentsFromDisk(): Promise<number> {
		const originalsRoot = path.join(this.rootDir, "originals");
		if (!fs.existsSync(originalsRoot)) return 0;
		let recovered = 0;
		const docDirs = await fsp.readdir(originalsRoot, { withFileTypes: true }).catch(() => []);
		for (const entry of docDirs) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const docId = entry.name;
			if (this.store.getDocument(docId)) continue;

			const docOrigDir = path.join(originalsRoot, docId);
			const files = await fsp.readdir(docOrigDir, { withFileTypes: true }).catch(() => []);
			const firstFile = files.find(f => f.isFile() && !f.name.endsWith(".tmp") && !f.name.startsWith("."));
			if (!firstFile) continue;

			try {
				const origAbs = path.join(docOrigDir, firstFile.name);
				const { sha256, sizeBytes } = await hashFileSha256(origAbs);
				const origRel = `originals/${docId}/${firstFile.name}`;
				const title = (path.parse(firstFile.name).name || firstFile.name).slice(0, 240);
				this.store.createDocument({
					id: docId,
					courseId: null,
					folder: "",
					title,
					originalFilename: firstFile.name,
					mimeType: inferLibraryMimeType(firstFile.name),
					sizeBytes,
					sha256,
					originalRelPath: origRel,
					sourceMeta: { origin: "upload", logicalUri: `lh-doc://${docId}` },
				});

				// If parsed output already exists on disk, re-index it immediately without re-parsing!
				const parsedDocDir = path.join(this.rootDir, "parsed", docId);
				if (fs.existsSync(parsedDocDir)) {
					const jobDirs = (await fsp.readdir(parsedDocDir, { withFileTypes: true }).catch(() => []))
						.filter(d => d.isDirectory() && !d.name.startsWith("."));
					if (jobDirs.length > 0) {
						// Pick the most recently modified parsed job output.
						const withMtime = await Promise.all(
							jobDirs.map(async d => {
								const full = path.join(parsedDocDir, d.name);
								const st = await fsp.stat(full).catch(() => null);
								return { name: d.name, full, mtime: st?.mtimeMs ?? 0 };
							}),
						);
						withMtime.sort((a, b) => b.mtime - a.mtime);
						const best = withMtime[0]!;
						const indexed = await indexParsedDirectory({
							libraryRoot: this.rootDir,
							docId,
							parsedDirAbs: best.full,
						});
						if (indexed.markdownRelPath || indexed.pageCount > 0) {
							this.store.replaceDocumentIndex(docId, {
								provider: "mineru-cloud",
								cacheKey: computeDocumentCacheKey(sha256, { provider: "mineru-cloud" }),
								parsedDirRelPath: `parsed/${docId}/${best.name}`,
								...indexed,
							});
						}
					}
				}
				recovered++;
			} catch {
				// Skip any corrupt orphan directory without blocking startup.
			}
		}
		return recovered;
	}

	/**
	 * Resume unfinished jobs after an application restart or background process recycle.
	 * Safe to call on server boot; idempotent.
	 */
	recoverPendingJobs(): LibraryParseJob[] {
		const recoverable = this.store.listRecoverableJobs();
		for (const job of recoverable) {
			if (!this.activeControllers.has(job.id) && !this.pendingQueue.includes(job.id)) {
				this.scheduleJob(job.id);
			}
		}
		return recoverable;
	}

	cancelJob(jobId: string): LibraryParseJob | null {
		const job = this.store.getJob(jobId);
		if (!job) return null;
		const idx = this.pendingQueue.indexOf(jobId);
		if (idx >= 0) this.pendingQueue.splice(idx, 1);
		const ctrl = this.activeControllers.get(jobId);
		if (ctrl) ctrl.abort(new Error("Cancelled by user"));
		const updated = this.store.updateJob(jobId, {
			state: "cancelled",
			message: "已取消",
			error: null,
		});
		const doc = this.store.getDocument(job.docId);
		if (doc && (doc.parseStatus === "queued" || doc.parseStatus === "parsing")) {
			this.store.updateDocument(doc.id, { parseStatus: doc.markdownRelPath ? "parsed" : "unparsed" });
		}
		return updated;
	}

	retryJob(jobId: string): LibraryParseJob {
		const job = this.store.getJob(jobId);
		if (!job) throw new Error(`Job not found: ${jobId}`);
		if (this.activeControllers.has(jobId)) return job;
		const nextState = job.remoteZipUrl
			? "downloading"
			: job.remoteBatchId
				? "queued_parse"
				: "queued_upload";
		const updated = this.store.updateJob(jobId, {
			state: nextState,
			error: null,
			message: "正在重试任务…",
		})!;
		this.store.updateDocument(job.docId, { parseStatus: "queued" });
		this.scheduleJob(jobId);
		return updated;
	}

	/** Wait for a specific job to reach a terminal state (helper for tests & synchronous callers). */
	async waitForJob(jobId: string, timeoutMs = 60_000): Promise<LibraryParseJob> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const job = this.store.getJob(jobId);
			if (!job) throw new Error(`Job disappeared: ${jobId}`);
			if (job.state === "completed" || job.state === "failed" || job.state === "cancelled") {
				return job;
			}
			if (Date.now() > deadline) throw new Error(`Timed out waiting for job ${jobId} (state=${job.state})`);
			await new Promise(r => setTimeout(r, 30));
		}
	}

	async deleteDocument(
		docId: string,
		opts?: { scope?: "local_only" | "all_devices"; deletedAt?: string },
	): Promise<boolean> {
		const doc = this.store.getDocument(docId);
		if (!doc) return false;
		const scope = opts?.scope ?? "local_only";
		for (const job of this.store.listJobs({ docId })) {
			if (this.activeControllers.has(job.id) || this.pendingQueue.includes(job.id)) {
				this.cancelJob(job.id);
			}
			await fsp.rm(path.join(this.rootDir, "tmp", "split", job.id), { recursive: true, force: true }).catch(() => {});
		}
		const deleted = this.store.deleteDocument(docId);
		if (deleted) {
			if (scope === "all_devices") {
				this.store.clearDocLocallyExcluded(doc.sha256);
				const prevTs = doc.updatedAt;
				const explicitDeletedAt = opts?.deletedAt?.trim();
				let deletedAt = explicitDeletedAt;
				if (!deletedAt) {
					const nowMs = Date.now();
					const prevMs = Date.parse(prevTs);
					deletedAt = new Date(Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs).toISOString();
				}
				this.store.markDocDeletedTombstone(doc.sha256, {
					deletedAt,
					docSyncId: doc.sourceMeta.originalDocId ?? doc.id,
				});
			} else {
				this.store.markDocLocallyExcluded(doc.sha256);
			}
		}
		await fsp.rm(path.join(this.rootDir, "originals", docId), { recursive: true, force: true }).catch(() => {});
		await fsp.rm(path.join(this.rootDir, "parsed", docId), { recursive: true, force: true }).catch(() => {});
		await fsp.rm(path.join(this.rootDir, "cache", "page-renders", docId), { recursive: true, force: true }).catch(() => {});
		return deleted;
	}

	// ─── Safe Original-PDF Purge & Storage Summary ─────────────────────────────

	/**
	 * Safely delete ONLY the original file for an already-parsed document while
	 * preserving Markdown, chapters, pages, figures, and FTS5 search index 100%.
	 */
	async purgeParsedOriginalPdf(docId: string): Promise<PurgeParsedOriginalResult> {
		const doc = this.store.getDocument(docId);
		if (!doc) {
			return { purged: false, freedBytes: 0, reason: "not_found" };
		}
		if (hasActiveJobs(this, docId)) {
			return { purged: false, freedBytes: 0, reason: "active_job" };
		}
		if (doc.parseStatus !== "parsed") {
			return { purged: false, freedBytes: 0, reason: "not_parsed" };
		}
		if (!doc.markdownRelPath) {
			return { purged: false, freedBytes: 0, reason: "missing_markdown" };
		}
		const mdAbs = resolveLibraryPath(this.rootDir, doc.markdownRelPath);
		if (!fs.existsSync(mdAbs)) {
			return { purged: false, freedBytes: 0, reason: "missing_markdown" };
		}
		if (!doc.originalRelPath) {
			return { purged: false, freedBytes: 0, reason: "already_purged" };
		}

		const origAbs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
		const st = await fsp.lstat(origAbs).catch(() => null);
		if (!st || st.isSymbolicLink() || !st.isFile()) {
			return { purged: false, freedBytes: 0, reason: "already_purged" };
		}

		const freedBytes = st.size;
		await fsp.rm(origAbs, { force: true });

		const originalSizeBytes = doc.sourceMeta.originalSizeBytes ?? (doc.sizeBytes > 0 ? doc.sizeBytes : freedBytes);
		this.store.updateDocument(doc.id, {
			sizeBytes: 0,
			sourceMeta: {
				...doc.sourceMeta,
				originalPurged: true,
				originalSizeBytes,
			},
		});

		return { purged: true, freedBytes };
	}

	/**
	 * Safely purge original files for all already-parsed documents whose parsed
	 * Markdown exists on disk, leaving unparsed/in-progress/failed docs untouched.
	 */
	async purgeAllParsedOriginalPdfs(): Promise<PurgeAllParsedOriginalsResult> {
		const parsedDocs = this.store.listDocuments({ status: "parsed" });
		let purgedCount = 0;
		let freedBytes = 0;
		const docIds: string[] = [];

		for (const doc of parsedDocs) {
			const result = await this.purgeParsedOriginalPdf(doc.id);
			if (result.purged) {
				purgedCount++;
				freedBytes += result.freedBytes;
				docIds.push(doc.id);
			}
		}

		return { purgedCount, freedBytes, docIds };
	}

	/**
	 * Compute full library storage breakdown plus the count and total bytes of
	 * original files belonging to already-parsed documents that can be safely purged.
	 */
	async getStorageSummary(): Promise<LibraryStorageSummary> {
		const base = await computeLibraryStorage(this);
		const parsedDocs = this.store.listDocuments({ status: "parsed" });
		let parsedOriginalCount = 0;
		let parsedOriginalBytes = 0;

		for (const doc of parsedDocs) {
			if (!doc.markdownRelPath || !doc.originalRelPath) continue;
			if (hasActiveJobs(this, doc.id)) continue;
			const mdAbs = resolveLibraryPath(this.rootDir, doc.markdownRelPath);
			if (!fs.existsSync(mdAbs)) continue;
			const origAbs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
			const st = await fsp.lstat(origAbs).catch(() => null);
			if (!st || st.isSymbolicLink() || !st.isFile()) continue;
			parsedOriginalCount++;
			parsedOriginalBytes += st.size;
		}

		return {
			...base,
			parsedOriginalCount,
			parsedOriginalBytes,
		};
	}

	// ─── Worker Scheduling ─────────────────────────────────────────────────────

	private scheduleJob(jobId: string): void {
		if (this.closed) return;
		if (!this.pendingQueue.includes(jobId)) this.pendingQueue.push(jobId);
		this.drainQueue();
	}

	private drainQueue(): void {
		if (this.closed) return;
		while (this.runningCount < this.maxConcurrency && this.pendingQueue.length > 0) {
			const jobId = this.pendingQueue.shift()!;
			if (this.activeControllers.has(jobId)) continue;
			this.runningCount++;
			void this.runJob(jobId).finally(() => {
				this.runningCount--;
				this.activeControllers.delete(jobId);
				this.drainQueue();
			});
		}
	}

	private async runJob(jobId: string): Promise<void> {
		const job = this.store.getJob(jobId);
		if (!job || job.state === "cancelled" || job.state === "completed") return;
		const doc = this.store.getDocument(job.docId);
		if (!doc) {
			this.store.updateJob(jobId, { state: "failed", error: "Document was deleted" });
			return;
		}
		const provider = this.registry.get(job.provider);
		if (!provider) {
			this.store.updateJob(jobId, { state: "failed", error: `Unknown provider: ${job.provider}` });
			this.store.updateDocument(doc.id, { parseStatus: "failed" });
			return;
		}
		if (provider.info.requiresCloudUpload && !job.userConsented) {
			this.store.updateJob(jobId, { state: "failed", error: "Cloud upload aborted: missing user consent" });
			this.store.updateDocument(doc.id, { parseStatus: "failed" });
			return;
		}

		const controller = new AbortController();
		this.activeControllers.set(jobId, controller);

		const originalFileAbs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
		const parsedRel = `parsed/${doc.id}/${job.id}`;
		const parsedOutputDirAbs = resolveLibraryPath(this.rootDir, parsedRel);
		const tempDirAbs = path.join(this.rootDir, "tmp");
		await fsp.mkdir(tempDirAbs, { recursive: true });

		this.store.updateJob(jobId, { attempts: job.attempts + 1, error: null });
		this.store.updateDocument(doc.id, { parseStatus: "parsing" });

		try {
			await provider.execute({
				job: this.store.getJob(jobId)!,
				doc,
				originalFileAbs,
				parsedOutputDirAbs,
				tempDirAbs,
				libraryRootDir: this.rootDir,
				signal: controller.signal,
				fetcher: this.fetcher,
				getAuth: this.getAuth,
				pollIntervalMs: this.pollIntervalMs,
				updateJob: (patch) => {
					this.store.updateJob(jobId, patch);
				},
			});

			controller.signal.throwIfAborted();
			this.store.updateJob(jobId, { state: "indexing", progress: 92, message: "正在写入章节、页码与全文索引…" });

			const indexed = await indexParsedDirectory({
				libraryRoot: this.rootDir,
				docId: doc.id,
				parsedDirAbs: parsedOutputDirAbs,
			});

			this.store.replaceDocumentIndex(doc.id, {
				provider: job.provider,
				cacheKey: job.cacheKey,
				parsedDirRelPath: parsedRel,
				...indexed,
			});

			let reviewNote = "";
			try {
				const report = JSON.parse(await fsp.readFile(path.join(parsedOutputDirAbs, "merge_report.json"), "utf8")) as {
					totalPages?: number;
					chunkCount?: number;
					needsReview?: unknown[];
				};
				const reviewCount = Array.isArray(report.needsReview) ? report.needsReview.length : 0;
				reviewNote = `；由 ${report.chunkCount ?? "?"} 个分片合并自 ${report.totalPages ?? "?"} 页原书${reviewCount ? `，${reviewCount} 处待核验（见 merge_report.json）` : ""}`;
			} catch {
				// Not a split result.
			}
			if (this.closed) return;
			this.store.updateJob(jobId, {
				state: "completed",
				progress: 100,
				message: `解析完成（${indexed.pageCount} 页，${indexed.chapters.length} 章节，${indexed.figures.length} 图表${reviewNote}）`,
				error: null,
			});
		} catch (err) {
			// Clean up partial output directory on failure/cancel, keeping original PDF intact!
			await fsp.rm(parsedOutputDirAbs, { recursive: true, force: true }).catch(() => {});
			if (this.closed) return;
			const latest = this.store.getJob(jobId);
			if (controller.signal.aborted || latest?.state === "cancelled") {
				this.store.updateJob(jobId, { state: "cancelled", message: "已取消", error: null });
				const freshDoc = this.store.getDocument(doc.id);
				if (freshDoc) {
					this.store.updateDocument(doc.id, { parseStatus: freshDoc.markdownRelPath ? "parsed" : "unparsed" });
				}
				return;
			}
			const msg = err instanceof Error ? err.message : String(err);
			this.store.updateJob(jobId, { state: "failed", message: "解析失败", error: msg });
			this.store.updateDocument(doc.id, { parseStatus: "failed" });
		}
	}

	// ─── Document Reading Helpers (for UI & Phase 3 Agent Tools) ───────────────

	async readDocumentMarkdown(docId: string): Promise<string | null> {
		const doc = this.store.getDocument(docId);
		if (!doc?.markdownRelPath) return null;
		const abs = resolveLibraryPath(this.rootDir, doc.markdownRelPath);
		if (!fs.existsSync(abs)) return null;
		return await fsp.readFile(abs, "utf8");
	}

	async readSection(docId: string, chapterId: string, opts?: { maxChars?: number; offset?: number }): Promise<{
		chapter: NonNullable<ReturnType<LibraryStore["getChapter"]>>;
		content: string;
		totalChars: number;
		truncated: boolean;
	} | null> {
		const chapter = this.store.getChapter(chapterId);
		if (!chapter || chapter.docId !== docId) return null;
		const md = await this.readDocumentMarkdown(docId);
		const maxChars = Math.max(500, Math.min(40_000, opts?.maxChars ?? 12_000));
		const offset = Math.max(0, opts?.offset ?? 0);

		let fullSlice = "";
		if (md) {
			const start = Math.max(0, Math.min(md.length, chapter.charStart));
			const end = Math.max(start, Math.min(md.length, chapter.charEnd));
			fullSlice = md.slice(start, end);
		} else if (chapter.pageStart !== null) {
			const pages = this.store.listPages(docId, chapter.pageStart, chapter.pageEnd ?? chapter.pageStart);
			fullSlice = pages.map(p => `[Page ${p.pageNo}]\n${p.textContent}`).join("\n\n");
		}
		const content = fullSlice.slice(offset, offset + maxChars);
		return {
			chapter,
			content,
			totalChars: fullSlice.length,
			truncated: offset + content.length < fullSlice.length,
		};
	}

	resolveDocumentAssetPath(docId: string, assetRelPath: string): string | null {
		const doc = this.store.getDocument(docId);
		if (!doc?.parsedDirRelPath) return null;
		const safeAsset = validateSafeRelativePath(assetRelPath);
		const parsedDirAbs = resolveLibraryPath(this.rootDir, doc.parsedDirRelPath);
		// Try relative to Markdown directory first, then parsed root.
		const candidates: string[] = [];
		if (doc.markdownRelPath) {
			const mdDirAbs = path.dirname(resolveLibraryPath(this.rootDir, doc.markdownRelPath));
			candidates.push(path.resolve(mdDirAbs, safeAsset));
		}
		candidates.push(path.resolve(parsedDirAbs, safeAsset));
		for (const cand of candidates) {
			if ((cand === parsedDirAbs || cand.startsWith(parsedDirAbs + path.sep)) && fs.existsSync(cand)) {
				return cand;
			}
		}
		return null;
	}

	resolveOriginalFilePath(docId: string): string | null {
		const doc = this.store.getDocument(docId);
		if (!doc) return null;
		const abs = resolveLibraryPath(this.rootDir, doc.originalRelPath);
		return fs.existsSync(abs) ? abs : null;
	}
}

// ─── Process-wide Singleton ───────────────────────────────────────────────────

const GLOBAL_KEY = Symbol.for("learnharness.library-manager");

export function getLibraryManager(): LibraryManager {
	const g = globalThis as Record<symbol, LibraryManager | undefined>;
	if (!g[GLOBAL_KEY]) {
		const mgr = new LibraryManager();
		void mgr.reconcileOrphanedDocumentsFromDisk().finally(() => {
			mgr.recoverPendingJobs();
		});
		g[GLOBAL_KEY] = mgr;
	}
	return g[GLOBAL_KEY]!;
}
