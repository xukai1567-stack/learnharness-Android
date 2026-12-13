import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { LIBRARY_DIR, PATHS } from "../../../config.ts";
import { parseExamsFile, type DocumentParseStatus, type ExamRecord } from "../../core/index.ts";
import { readWebDavAuth, writeWebDavAuth, type WebDavAuth } from "../../store/auth.ts";
export { readWebDavAuth, writeWebDavAuth };
import { readExams, readExamTombstones, writeExamTombstones } from "../../store/exams.ts";
import { exportDocumentBundle, importDocumentBundle } from "./bundle.ts";
import type { LibraryManager } from "./manager.ts";

const SETTINGS_FILENAME = "webdav-settings.json";

export interface WebDavSyncSettings {
	baseUrl: string;
	remotePath: string;
	username: string;
	lastSyncAt: string | null;
}

export const DEFAULT_WEBDAV_SETTINGS: Readonly<WebDavSyncSettings> = Object.freeze({
	baseUrl: "",
	remotePath: "/LearnHarnessLibrary",
	username: "",
	lastSyncAt: null,
});

export interface WebDavRemoteItem {
	sha256: string;
	title: string;
	parseStatus: DocumentParseStatus;
	bundlePath: string;
	updatedAt: string;
}

export interface WebDavRemoteIndex {
	schemaVersion: 1;
	items: Record<string, WebDavRemoteItem>;
	updatedAt: string;
}

export interface WebDavSyncReport {
	pushed: number;
	pulled: number;
	skipped: number;
	examsSynced?: number;
	zhCacheSynced?: number;
	errors: string[];
	warnings?: string[];
	syncedAt: string;
}

export interface ZhCacheEntry {
	zh: string;
	model: string;
	updatedAt: string;
}

function parseRemoteTombstones(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const deleted = (raw as { deleted?: unknown }).deleted;
	if (deleted === undefined) return {};
	if (!deleted || typeof deleted !== "object" || Array.isArray(deleted)) {
		throw new Error("无效的远程 deleted 字段");
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(deleted)) {
		if (typeof k === "string" && typeof v === "string" && v.trim()) {
			out[k] = v;
		}
	}
	return out;
}

function sameStringRecord(a: Record<string, string>, b: Record<string, string>): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every((k) => a[k] === b[k]);
}

export function mergeExamRecords(
	local: ExamRecord[],
	remote: ExamRecord[],
	localTombstones: Record<string, string> = {},
	remoteTombstones: Record<string, string> = {},
): {
	merged: ExamRecord[];
	mergedTombstones: Record<string, string>;
	changedLocal: boolean;
	changedRemote: boolean;
} {
	const localById = new Map(local.map((e) => [e.id, e]));
	const remoteById = new Map(remote.map((e) => [e.id, e]));
	const allTombstoneIds = new Set([...Object.keys(localTombstones), ...Object.keys(remoteTombstones)]);
	const mergedTombstones: Record<string, string> = {};
	for (const id of allTombstoneIds) {
		const lt = localTombstones[id];
		const rt = remoteTombstones[id];
		if (lt && rt) mergedTombstones[id] = lt >= rt ? lt : rt;
		else if (lt) mergedTombstones[id] = lt;
		else if (rt) mergedTombstones[id] = rt;
	}

	const allIds = new Set([...localById.keys(), ...remoteById.keys()]);
	const merged: ExamRecord[] = [];
	let changedLocal = false;
	let changedRemote = false;

	for (const id of allIds) {
		const l = localById.get(id);
		const r = remoteById.get(id);
		let winner: ExamRecord | undefined;
		if (l && !r) {
			winner = l;
			changedRemote = true;
		} else if (!l && r) {
			winner = r;
			changedLocal = true;
		} else if (l && r) {
			if (r.updatedAt > l.updatedAt) {
				winner = r;
				changedLocal = true;
			} else if (l.updatedAt > r.updatedAt) {
				winner = l;
				changedRemote = true;
			} else {
				winner = l;
			}
		}
		if (!winner) continue;

		const deletedAt = mergedTombstones[id];
		if (deletedAt && deletedAt > winner.updatedAt) {
			if (l) changedLocal = true;
			if (r) changedRemote = true;
			continue;
		}
		if (deletedAt && winner.updatedAt >= deletedAt) {
			delete mergedTombstones[id];
		}
		merged.push(winner);
	}

	if (!sameStringRecord(mergedTombstones, localTombstones)) changedLocal = true;
	if (!sameStringRecord(mergedTombstones, remoteTombstones)) changedRemote = true;

	return { merged, mergedTombstones, changedLocal, changedRemote };
}

export function mergeZhCacheEntries(
	local: Record<string, ZhCacheEntry>,
	remote: Record<string, ZhCacheEntry>,
): { merged: Record<string, ZhCacheEntry>; changedLocal: boolean; changedRemote: boolean } {
	const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)]);
	const merged: Record<string, ZhCacheEntry> = {};
	let changedLocal = false;
	let changedRemote = false;

	for (const key of allKeys) {
		const l = local[key];
		const r = remote[key];
		if (l && !r) {
			merged[key] = l;
			changedRemote = true;
		} else if (!l && r) {
			merged[key] = r;
			changedLocal = true;
		} else if (l && r) {
			if (r.updatedAt > l.updatedAt) {
				merged[key] = r;
				changedLocal = true;
			} else if (l.updatedAt > r.updatedAt) {
				merged[key] = l;
				changedRemote = true;
			} else {
				merged[key] = l;
			}
		}
	}
	return { merged, changedLocal, changedRemote };
}

export function normalizeWebDavBaseUrl(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("WebDAV 服务器地址格式无效");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("WebDAV 服务器地址必须以 http:// 或 https:// 开头");
	}
	if (parsed.username || parsed.password) {
		throw new Error("请勿在服务器地址中嵌入用户名或密码");
	}
	return trimmed;
}

export function sanitizeWebDavRemotePath(raw: string): string {
	const trimmed = raw.trim().replace(/\\/g, "/");
	if (!trimmed) return "/LearnHarnessLibrary";
	const segments = trimmed.split("/").filter((s) => s.length > 0 && s !== ".");
	if (segments.some((s) => s === "..")) {
		throw new Error("远端目录不能包含 ..");
	}
	return `/${segments.join("/")}`;
}

export function readWebDavSyncSettings(rootDir = LIBRARY_DIR): WebDavSyncSettings {
	const file = path.join(rootDir, SETTINGS_FILENAME);
	try {
		if (!fs.existsSync(file)) return { ...DEFAULT_WEBDAV_SETTINGS };
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
		let baseUrl = "";
		if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) {
			try { baseUrl = normalizeWebDavBaseUrl(raw.baseUrl); } catch { baseUrl = ""; }
		}
		let remotePath = DEFAULT_WEBDAV_SETTINGS.remotePath;
		if (typeof raw.remotePath === "string" && raw.remotePath.trim()) {
			try { remotePath = sanitizeWebDavRemotePath(raw.remotePath); } catch { remotePath = DEFAULT_WEBDAV_SETTINGS.remotePath; }
		}
		return {
			baseUrl,
			remotePath,
			username: typeof raw.username === "string" ? raw.username.trim() : "",
			lastSyncAt: typeof raw.lastSyncAt === "string" ? raw.lastSyncAt : null,
		};
	} catch {
		return { ...DEFAULT_WEBDAV_SETTINGS };
	}
}

export async function writeWebDavSyncSettings(
	patch: Partial<WebDavSyncSettings>,
	rootDir = LIBRARY_DIR,
): Promise<WebDavSyncSettings> {
	const current = readWebDavSyncSettings(rootDir);
	const next: WebDavSyncSettings = {
		baseUrl: patch.baseUrl !== undefined ? normalizeWebDavBaseUrl(patch.baseUrl) : current.baseUrl,
		remotePath: patch.remotePath !== undefined ? sanitizeWebDavRemotePath(patch.remotePath) : current.remotePath,
		username: patch.username !== undefined ? patch.username.trim() : current.username,
		lastSyncAt: patch.lastSyncAt !== undefined ? patch.lastSyncAt : current.lastSyncAt,
	};
	await fsp.mkdir(rootDir, { recursive: true });
	const file = path.join(rootDir, SETTINGS_FILENAME);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
	await fsp.rename(tmp, file);
	return next;
}

function buildAuthHeader(username: string, password: string): Record<string, string> {
	if (!username && !password) return {};
	const token = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
	return { Authorization: `Basic ${token}` };
}

function joinWebDavUrl(baseUrl: string, remotePath: string, rel = ""): string {
	const cleanBase = baseUrl.replace(/\/+$/, "");
	const cleanRemote = remotePath.replace(/\/+$/, "");
	const cleanRel = rel.replace(/^\/+/, "");
	return cleanRel ? `${cleanBase}${cleanRemote}/${cleanRel}` : `${cleanBase}${cleanRemote}`;
}

export async function ensureWebDavDir(
	baseUrl: string,
	remotePath: string,
	headers: Record<string, string>,
	fetchImpl: typeof fetch = fetch,
): Promise<void> {
	const segments = remotePath.split("/").filter(Boolean);
	let acc = "";
	for (const seg of segments) {
		acc += `/${seg}`;
		const url = `${baseUrl.replace(/\/+$/, "")}${acc}`;
		const res = await fetchImpl(url, { method: "MKCOL", headers });
		if (!res.ok && res.status !== 405 && res.status !== 409 && res.status !== 301) {
			throw new Error(`创建远端目录失败 (${acc}): HTTP ${res.status}`);
		}
	}
}

export async function testWebDavConnection(opts: {
	baseUrl: string;
	remotePath: string;
	username: string;
	password: string;
	fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; message: string }> {
	const baseUrl = normalizeWebDavBaseUrl(opts.baseUrl);
	if (!baseUrl) throw new Error("请填写 WebDAV 服务器地址");
	const remotePath = sanitizeWebDavRemotePath(opts.remotePath);
	const fetchImpl = opts.fetchImpl ?? fetch;
	const headers = buildAuthHeader(opts.username, opts.password);

	const res = await fetchImpl(baseUrl, { method: "OPTIONS", headers });
	if (res.status === 401 || res.status === 403) {
		throw new Error(`认证失败 (HTTP ${res.status})，请检查用户名与密码`);
	}
	await ensureWebDavDir(baseUrl, remotePath, headers, fetchImpl);
	return { ok: true, message: "WebDAV 连接与目录权限校验成功" };
}

export async function syncLibraryWithWebDav(
	mgr: LibraryManager,
	opts?: {
		direction?: "both" | "push" | "pull";
		settingsOverride?: Partial<WebDavSyncSettings>;
		authOverride?: WebDavAuth;
		fetchImpl?: typeof fetch;
		dataDir?: string;
	},
): Promise<WebDavSyncReport> {
	const dataDir = opts?.dataDir ?? PATHS.data;
	const saved = readWebDavSyncSettings(mgr.rootDir);
	const settings: WebDavSyncSettings = { ...saved, ...opts?.settingsOverride };
	const baseUrl = normalizeWebDavBaseUrl(settings.baseUrl);
	if (!baseUrl) throw new Error("请先配置 WebDAV 服务器地址");
	const remotePath = sanitizeWebDavRemotePath(settings.remotePath);
	const auth = opts?.authOverride ?? readWebDavAuth();
	const username = settings.username || auth.username || "";
	const password = auth.password || "";
	const headers = buildAuthHeader(username, password);
	const fetchImpl = opts?.fetchImpl ?? fetch;
	const direction = opts?.direction ?? "both";

	await ensureWebDavDir(baseUrl, remotePath, headers, fetchImpl);
	await ensureWebDavDir(baseUrl, `${remotePath}/bundles`, headers, fetchImpl);

	const indexUrl = joinWebDavUrl(baseUrl, remotePath, "index.json");
	let remoteIndex: WebDavRemoteIndex = {
		schemaVersion: 1,
		items: {},
		updatedAt: new Date().toISOString(),
	};

	const idxRes = await fetchImpl(indexUrl, { method: "GET", headers });
	if (idxRes.ok) {
		try {
			const parsed = (await idxRes.json()) as Partial<WebDavRemoteIndex>;
			if (parsed && parsed.items && typeof parsed.items === "object") {
				remoteIndex.items = parsed.items;
			}
		} catch {
			// Start with empty index if remote index is malformed.
		}
	} else if (idxRes.status !== 404) {
		throw new Error(`读取远端索引失败: HTTP ${idxRes.status}`);
	}

	let pushed = 0;
	let pulled = 0;
	let skipped = 0;
	const errors: string[] = [];

	// 1. Push local docs
	if (direction === "both" || direction === "push") {
		const localDocs = mgr.store.listDocuments();
		for (const doc of localDocs) {
			const remoteItem = remoteIndex.items[doc.sha256];
			const shouldPush = !remoteItem || (doc.parseStatus === "parsed" && remoteItem.parseStatus !== "parsed");
			if (!shouldPush) {
				skipped++;
				continue;
			}
			const tmpZip = path.join(mgr.rootDir, "tmp", `webdav-push-${doc.id}-${Date.now()}.lhdoc.zip`);
			try {
				await exportDocumentBundle(mgr, doc.id, tmpZip);
				const buf = await fsp.readFile(tmpZip);
				const bundleRel = `bundles/${doc.sha256}.lhdoc.zip`;
				const putRes = await fetchImpl(joinWebDavUrl(baseUrl, remotePath, bundleRel), {
					method: "PUT",
					headers: { ...headers, "Content-Type": "application/zip" },
					body: buf,
				});
				if (!putRes.ok) {
					throw new Error(`HTTP ${putRes.status}`);
				}
				remoteIndex.items[doc.sha256] = {
					sha256: doc.sha256,
					title: doc.title,
					parseStatus: doc.parseStatus,
					bundlePath: bundleRel,
					updatedAt: new Date().toISOString(),
				};
				pushed++;
			} catch (err) {
				errors.push(`推送《${doc.title}》失败: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				await fsp.rm(tmpZip, { force: true }).catch(() => {});
			}
		}
	}

	// 2. Pull remote docs
	if (direction === "both" || direction === "pull") {
		for (const item of Object.values(remoteIndex.items)) {
			const localDoc = mgr.store.findDocumentBySha256(item.sha256);
			const shouldPull = !localDoc || (item.parseStatus === "parsed" && localDoc.parseStatus !== "parsed");
			if (!shouldPull) {
				skipped++;
				continue;
			}
			const tmpZip = path.join(mgr.rootDir, "tmp", `webdav-pull-${item.sha256.slice(0, 12)}-${Date.now()}.lhdoc.zip`);
			try {
				const getRes = await fetchImpl(joinWebDavUrl(baseUrl, remotePath, item.bundlePath), {
					method: "GET",
					headers,
				});
				if (!getRes.ok) {
					throw new Error(`HTTP ${getRes.status}`);
				}
				const buf = Buffer.from(await getRes.arrayBuffer());
				await fsp.mkdir(path.dirname(tmpZip), { recursive: true });
				await fsp.writeFile(tmpZip, buf);
				const imported = await importDocumentBundle(mgr, tmpZip, { ensureCourseByName: true });
				if (imported.status === "skipped") skipped++;
				else pulled++;
			} catch (err) {
				errors.push(`拉取《${item.title}》失败: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				await fsp.rm(tmpZip, { force: true }).catch(() => {});
			}
		}
	}

	if (pushed > 0 || !idxRes.ok) {
		remoteIndex.updatedAt = new Date().toISOString();
		const putIdx = await fetchImpl(indexUrl, {
			method: "PUT",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify(remoteIndex, null, 2),
		});
		if (!putIdx.ok) {
			errors.push(`更新远端索引失败: HTTP ${putIdx.status}`);
		}
	}

	const syncedAt = new Date().toISOString();
	let examsSynced: number | undefined;
	let zhCacheSynced: number | undefined;
	const warnings: string[] = [];

	// 3. Sync Exams & zh-cn-ui model cache under <remotePath>/meta/
	try {
		await fetchImpl(joinWebDavUrl(baseUrl, remotePath, "meta"), { method: "MKCOL", headers });
	} catch {
		// Ignore MKCOL errors; individual PUTs will report if server blocks writes.
	}

	// 3a. Exams
	try {
		const examsUrl = joinWebDavUrl(baseUrl, remotePath, "meta/exams.json");
		const fetchRemoteExams = async (): Promise<{
			remoteFound: boolean;
			remoteExams: ExamRecord[];
			remoteTombstones: Record<string, string>;
			etag: string | null;
			rawText: string | null;
		}> => {
			const exRes = await fetchImpl(examsUrl, { method: "GET", headers });
			if (exRes.status === 404) {
				return { remoteFound: false, remoteExams: [], remoteTombstones: {}, etag: null, rawText: null };
			}
			if (!exRes.ok) {
				throw new Error(`读取远程考试日程失败: HTTP ${exRes.status}`);
			}
			const etag = exRes.headers?.get?.("etag") || exRes.headers?.get?.("ETag") || null;
			const raw = (await exRes.json()) as unknown;
			const parsed = parseExamsFile(raw);
			const remoteTombstones = parseRemoteTombstones(raw);
			return {
				remoteFound: true,
				remoteExams: parsed.exams,
				remoteTombstones,
				etag,
				rawText: JSON.stringify(raw, null, 2),
			};
		};

		const localExams = readExams(dataDir);
		const localTombstones = readExamTombstones(dataDir);
		let remoteState = await fetchRemoteExams();
		let mergeRes = mergeExamRecords(
			localExams,
			remoteState.remoteExams,
			localTombstones,
			remoteState.remoteTombstones,
		);

		const writeLocalExamsAndTombstones = async (
			merged: ExamRecord[],
			mergedTombstones: Record<string, string>,
		) => {
			const exFile = path.join(dataDir, "exams.json");
			await fsp.mkdir(path.dirname(exFile), { recursive: true });
			const tmpEx = `${exFile}.tmp-${process.pid}-${Date.now()}`;
			await fsp.writeFile(tmpEx, JSON.stringify({ version: 1, exams: merged }, null, 2) + "\n", "utf8");
			await fsp.rename(tmpEx, exFile);
			writeExamTombstones(mergedTombstones, dataDir);
		};

		if (mergeRes.changedLocal && (direction === "both" || direction === "pull")) {
			await writeLocalExamsAndTombstones(mergeRes.merged, mergeRes.mergedTombstones);
		}

		const hasExamPayload = mergeRes.merged.length > 0 || Object.keys(mergeRes.mergedTombstones).length > 0;
		if ((direction === "both" || direction === "push") && hasExamPayload && (!remoteState.remoteFound || mergeRes.changedRemote)) {
			const putExamsWithCondition = async (state: typeof remoteState, bodyObj: unknown) => {
				const putHeaders: Record<string, string> = { ...headers, "Content-Type": "application/json" };
				if (!state.remoteFound) {
					putHeaders["If-None-Match"] = "*";
				} else if (state.etag) {
					putHeaders["If-Match"] = state.etag;
				} else if (state.rawText !== null) {
					const ts = new Date().toISOString().replace(/[:.]/g, "-");
					const backupUrl = joinWebDavUrl(baseUrl, remotePath, `meta/exams.backup-${ts}.json`);
					await fetchImpl(backupUrl, {
						method: "PUT",
						headers: { ...headers, "Content-Type": "application/json" },
						body: state.rawText,
					}).catch(() => {});
					warnings.push(`考试日程远程缺少 ETag，已先创建备份 meta/exams.backup-${ts}.json`);
				}
				return fetchImpl(examsUrl, {
					method: "PUT",
					headers: putHeaders,
					body: JSON.stringify(bodyObj, null, 2),
				});
			};

			let putEx = await putExamsWithCondition(remoteState, {
				version: 1,
				exams: mergeRes.merged,
				...(Object.keys(mergeRes.mergedTombstones).length > 0 ? { deleted: mergeRes.mergedTombstones } : {}),
			});
			if (putEx.status === 412) {
				remoteState = await fetchRemoteExams();
				mergeRes = mergeExamRecords(
					localExams,
					remoteState.remoteExams,
					localTombstones,
					remoteState.remoteTombstones,
				);
				if (mergeRes.changedLocal && direction === "both") {
					await writeLocalExamsAndTombstones(mergeRes.merged, mergeRes.mergedTombstones);
				}
				putEx = await putExamsWithCondition(remoteState, {
					version: 1,
					exams: mergeRes.merged,
					...(Object.keys(mergeRes.mergedTombstones).length > 0 ? { deleted: mergeRes.mergedTombstones } : {}),
				});
			}
			if (!putEx.ok) errors.push(`同步考试日程失败: HTTP ${putEx.status}`);
		}
		examsSynced = mergeRes.merged.length;
	} catch (err) {
		errors.push(`同步考试日程失败: ${err instanceof Error ? err.message : String(err)}`);
	}

	// 3b. zh-cn-ui model cache
	try {
		const cacheUrl = joinWebDavUrl(baseUrl, remotePath, "meta/zh-cn-ui-cache.json");
		const cacheFile = path.join(dataDir, "plugins", "zh-cn-ui", "data", "model-cache.json");
		const parseCacheEntries = (raw: unknown): Record<string, ZhCacheEntry> => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				throw new Error("无效的远程汉化缓存格式");
			}
			const entries = (raw as { entries?: unknown }).entries;
			if (entries !== undefined && (!entries || typeof entries !== "object" || Array.isArray(entries))) {
				throw new Error("无效的远程汉化缓存 entries 字段");
			}
			const out: Record<string, ZhCacheEntry> = {};
			for (const [k, v] of Object.entries((entries as Record<string, unknown>) ?? {})) {
				if (v && typeof v === "object" && typeof (v as ZhCacheEntry).zh === "string") {
					const rec = v as ZhCacheEntry;
					out[k] = { zh: rec.zh, model: rec.model || "", updatedAt: rec.updatedAt || "" };
				}
			}
			return out;
		};
		const readLocalCache = (): Record<string, ZhCacheEntry> => {
			try {
				if (!fs.existsSync(cacheFile)) return {};
				const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as unknown;
				return parseCacheEntries(raw);
			} catch {
				return {};
			}
		};
		const fetchRemoteCache = async (): Promise<{
			remoteFound: boolean;
			remoteCache: Record<string, ZhCacheEntry>;
			etag: string | null;
			rawText: string | null;
		}> => {
			const cRes = await fetchImpl(cacheUrl, { method: "GET", headers });
			if (cRes.status === 404) {
				return { remoteFound: false, remoteCache: {}, etag: null, rawText: null };
			}
			if (!cRes.ok) {
				throw new Error(`读取远程汉化缓存失败: HTTP ${cRes.status}`);
			}
			const etag = cRes.headers?.get?.("etag") || cRes.headers?.get?.("ETag") || null;
			const raw = (await cRes.json()) as unknown;
			const remoteCache = parseCacheEntries(raw);
			return {
				remoteFound: true,
				remoteCache,
				etag,
				rawText: JSON.stringify(raw, null, 2),
			};
		};

		const localCache = readLocalCache();
		let remoteState = await fetchRemoteCache();
		let mergeRes = mergeZhCacheEntries(localCache, remoteState.remoteCache);

		const writeLocalCache = async (merged: Record<string, ZhCacheEntry>) => {
			await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
			const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
			await fsp.writeFile(tmp, JSON.stringify({ version: 1, entries: merged }, null, 2) + "\n", "utf8");
			await fsp.rename(tmp, cacheFile);
		};

		if (mergeRes.changedLocal && (direction === "both" || direction === "pull")) {
			await writeLocalCache(mergeRes.merged);
		}
		if ((direction === "both" || direction === "push") && Object.keys(mergeRes.merged).length > 0 && (!remoteState.remoteFound || mergeRes.changedRemote)) {
			const putCacheWithCondition = async (state: typeof remoteState, merged: Record<string, ZhCacheEntry>) => {
				const putHeaders: Record<string, string> = { ...headers, "Content-Type": "application/json" };
				if (!state.remoteFound) {
					putHeaders["If-None-Match"] = "*";
				} else if (state.etag) {
					putHeaders["If-Match"] = state.etag;
				} else if (state.rawText !== null) {
					const ts = new Date().toISOString().replace(/[:.]/g, "-");
					const backupUrl = joinWebDavUrl(baseUrl, remotePath, `meta/zh-cn-ui-cache.backup-${ts}.json`);
					await fetchImpl(backupUrl, {
						method: "PUT",
						headers: { ...headers, "Content-Type": "application/json" },
						body: state.rawText,
					}).catch(() => {});
					warnings.push(`汉化缓存远程缺少 ETag，已先创建备份 meta/zh-cn-ui-cache.backup-${ts}.json`);
				}
				return fetchImpl(cacheUrl, {
					method: "PUT",
					headers: putHeaders,
					body: JSON.stringify({ version: 1, entries: merged }, null, 2),
				});
			};

			let putCache = await putCacheWithCondition(remoteState, mergeRes.merged);
			if (putCache.status === 412) {
				remoteState = await fetchRemoteCache();
				mergeRes = mergeZhCacheEntries(localCache, remoteState.remoteCache);
				if (mergeRes.changedLocal && direction === "both") {
					await writeLocalCache(mergeRes.merged);
				}
				putCache = await putCacheWithCondition(remoteState, mergeRes.merged);
			}
			if (!putCache.ok) errors.push(`同步汉化缓存失败: HTTP ${putCache.status}`);
		}
		zhCacheSynced = Object.keys(mergeRes.merged).length;
	} catch (err) {
		errors.push(`同步汉化缓存失败: ${err instanceof Error ? err.message : String(err)}`);
	}

	await writeWebDavSyncSettings({ lastSyncAt: syncedAt }, mgr.rootDir);
	return { pushed, pulled, skipped, examsSynced, zhCacheSynced, errors, ...(warnings.length > 0 ? { warnings } : {}), syncedAt };
}
