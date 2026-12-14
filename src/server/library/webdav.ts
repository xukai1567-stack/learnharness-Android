import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { LIBRARY_DIR, PATHS } from "../../../config.ts";
import { assertWebdavAllowed } from "./sync-mode.ts";
import { parseExamsFile, type DocumentParseStatus, type ExamRecord, type LibraryCourse } from "../../core/index.ts";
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
	docSyncId?: string;
	courseSyncId?: string | null;
	titleUpdatedAt?: string;
	metadataUpdatedAt?: string;
}

export type WebDavRemoteIndexItem = WebDavRemoteItem;

export interface WebDavDeletedDocTombstone {
	deletedAt: string;
	docSyncId?: string;
}

export interface WebDavRemoteIndex {
	schemaVersion: 1;
	items: Record<string, WebDavRemoteItem>;
	deletedDocs?: Record<string, WebDavDeletedDocTombstone>;
	updatedAt: string;
}

export interface WebDavRemoteCourse {
	id: string;
	syncId: string;
	name: string;
	description: string;
	folderPath: string;
	createdAt: string;
	updatedAt: string;
}

export interface WebDavSyncReport {
	pushed: number;
	pulled: number;
	skipped: number;
	coursesSynced?: number;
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

function toRemoteCourse(c: LibraryCourse | WebDavRemoteCourse): WebDavRemoteCourse {
	const syncId = (c.syncId && c.syncId.trim()) || c.id;
	return {
		id: syncId,
		syncId,
		name: c.name,
		description: c.description ?? "",
		folderPath: c.folderPath ?? "",
		createdAt: c.createdAt,
		updatedAt: c.updatedAt,
	};
}

export function mergeCourseRecords(
	local: LibraryCourse[],
	remote: WebDavRemoteCourse[],
	localTombstones: Record<string, string> = {},
	remoteTombstones: Record<string, string> = {},
): {
	merged: WebDavRemoteCourse[];
	mergedTombstones: Record<string, string>;
	changedLocal: boolean;
	changedRemote: boolean;
} {
	const localBySyncId = new Map(local.map((c) => [c.syncId || c.id, toRemoteCourse(c)]));
	const remoteBySyncId = new Map(remote.map((c) => [c.syncId || c.id, toRemoteCourse(c)]));
	const allTombstoneIds = new Set([...Object.keys(localTombstones), ...Object.keys(remoteTombstones)]);
	const mergedTombstones: Record<string, string> = {};
	for (const id of allTombstoneIds) {
		const lt = localTombstones[id];
		const rt = remoteTombstones[id];
		if (lt && rt) mergedTombstones[id] = lt >= rt ? lt : rt;
		else if (lt) mergedTombstones[id] = lt;
		else if (rt) mergedTombstones[id] = rt;
	}

	const allIds = new Set([...localBySyncId.keys(), ...remoteBySyncId.keys()]);
	const merged: WebDavRemoteCourse[] = [];
	let changedLocal = false;
	let changedRemote = false;

	for (const syncId of allIds) {
		const l = localBySyncId.get(syncId);
		const r = remoteBySyncId.get(syncId);
		let winner: WebDavRemoteCourse | undefined;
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

		const deletedAt = mergedTombstones[syncId];
		if (deletedAt && deletedAt > winner.updatedAt) {
			if (l) changedLocal = true;
			if (r) changedRemote = true;
			continue;
		}
		if (deletedAt && winner.updatedAt >= deletedAt) {
			delete mergedTombstones[syncId];
		}
		merged.push(winner);
	}

	if (!sameStringRecord(mergedTombstones, localTombstones)) changedLocal = true;
	if (!sameStringRecord(mergedTombstones, remoteTombstones)) changedRemote = true;

	return { merged, mergedTombstones, changedLocal, changedRemote };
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
	rootDir = LIBRARY_DIR,
): Promise<void> {
	if (fs.existsSync(path.join(rootDir, "sync-mode.json")) || rootDir === LIBRARY_DIR) {
		assertWebdavAllowed(rootDir, "ensureWebDavDir");
	}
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
	rootDir?: string;
}): Promise<{ ok: boolean; message: string }> {
	const rootDir = opts.rootDir ?? LIBRARY_DIR;
	if (fs.existsSync(path.join(rootDir, "sync-mode.json")) || !opts.baseUrl?.trim()) {
		assertWebdavAllowed(rootDir, "testWebDavConnection");
	}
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

function safeErrorMessage(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.replace(/Authorization\s*:\s*[^\s,;]+(\s+[^\s,;]+)?/gi, "Authorization: [redacted]").slice(0, 300);
}

export function isStrongEtag(etag: string | null | undefined): boolean {
	if (typeof etag !== "string") return false;
	const trimmed = etag.trim();
	if (!trimmed) return false;
	if (/^w\//i.test(trimmed)) return false;
	return true;
}

function getResponseEtag(res: Response): string | null {
	return res.headers?.get?.("etag") || res.headers?.get?.("ETag") || null;
}

export function parseWebDavRemoteIndex(rawText: string): WebDavRemoteIndex {
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch {
		throw new Error("远端索引 JSON 解析失败");
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("远端索引根节点必须为对象");
	}
	const obj = raw as Record<string, unknown>;
	if (obj.schemaVersion !== 1) {
		throw new Error(`不支持的远端索引版本: ${String(obj.schemaVersion)}`);
	}
	if (!obj.items || typeof obj.items !== "object" || Array.isArray(obj.items)) {
		throw new Error("远端索引 items 字段无效");
	}
	const validatedItems: Record<string, WebDavRemoteItem> = {};
	for (const [key, val] of Object.entries(obj.items as Record<string, unknown>)) {
		if (!val || typeof val !== "object" || Array.isArray(val)) {
			throw new Error(`远端索引条目 ${key} 格式无效`);
		}
		const rec = val as Record<string, unknown>;
		if (typeof rec.sha256 !== "string" || !rec.sha256.trim()) {
			throw new Error(`远端索引条目 ${key} 缺少有效 sha256`);
		}
		if (typeof rec.title !== "string" || !rec.title.trim()) {
			throw new Error(`远端索引条目 ${key} 缺少有效 title`);
		}
		if (typeof rec.bundlePath !== "string" || !rec.bundlePath.trim() || rec.bundlePath.includes("..")) {
			throw new Error(`远端索引条目 ${key} 缺少有效 bundlePath`);
		}
		const parseStatus: DocumentParseStatus =
			rec.parseStatus === "parsed" ||
			rec.parseStatus === "parsing" ||
			rec.parseStatus === "failed" ||
			rec.parseStatus === "unparsed"
				? rec.parseStatus
				: "unparsed";
		validatedItems[key] = {
			sha256: rec.sha256,
			title: rec.title,
			parseStatus,
			bundlePath: rec.bundlePath,
			updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
			...(typeof rec.docSyncId === "string" && rec.docSyncId.trim() ? { docSyncId: rec.docSyncId.trim() } : {}),
			...(rec.courseSyncId === null
				? { courseSyncId: null }
				: typeof rec.courseSyncId === "string" && rec.courseSyncId.trim()
					? { courseSyncId: rec.courseSyncId.trim() }
					: {}),
			...(typeof rec.titleUpdatedAt === "string" && rec.titleUpdatedAt.trim() ? { titleUpdatedAt: rec.titleUpdatedAt.trim() } : {}),
			...(typeof rec.metadataUpdatedAt === "string" && rec.metadataUpdatedAt.trim() ? { metadataUpdatedAt: rec.metadataUpdatedAt.trim() } : {}),
		};
	}
	let deletedDocs: Record<string, WebDavDeletedDocTombstone> | undefined;
	if (obj.deletedDocs !== undefined) {
		if (!obj.deletedDocs || typeof obj.deletedDocs !== "object" || Array.isArray(obj.deletedDocs)) {
			throw new Error("远端索引 deletedDocs 字段无效");
		}
		const parsedDeleted: Record<string, WebDavDeletedDocTombstone> = {};
		for (const [sha, val] of Object.entries(obj.deletedDocs as Record<string, unknown>)) {
			if (!val || typeof val !== "object" || Array.isArray(val)) continue;
			const rec = val as Record<string, unknown>;
			if (typeof rec.deletedAt === "string" && rec.deletedAt.trim()) {
				parsedDeleted[sha.toLowerCase()] = {
					deletedAt: rec.deletedAt.trim(),
					...(typeof rec.docSyncId === "string" && rec.docSyncId.trim() ? { docSyncId: rec.docSyncId.trim() } : {}),
				};
			}
		}
		if (Object.keys(parsedDeleted).length > 0) {
			deletedDocs = parsedDeleted;
		}
	}
	return {
		schemaVersion: 1,
		items: validatedItems,
		...(deletedDocs ? { deletedDocs } : {}),
		updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
	};
}

interface ConditionalRemoteState {
	remoteFound: boolean;
	etag: string | null;
	rawText: string | null;
}

async function conditionalPutJson<TState extends ConditionalRemoteState>(opts: {
	url: string;
	baseUrl: string;
	remotePath: string;
	backupRelPrefix: string;
	resourceLabel: string;
	headers: Record<string, string>;
	fetchImpl: typeof fetch;
	initialState: TState;
	initialBody: string;
	onConflictRefetch: () => Promise<{ state: TState; body: string }>;
	warnings: string[];
	errors: string[];
}): Promise<boolean> {
	const {
		url,
		baseUrl,
		remotePath,
		backupRelPrefix,
		resourceLabel,
		headers,
		fetchImpl,
		onConflictRefetch,
		warnings,
		errors,
	} = opts;

	let state = opts.initialState;
	let body = opts.initialBody;

	for (let attempt = 0; attempt < 2; attempt++) {
		const putHeaders: Record<string, string> = { ...headers, "Content-Type": "application/json" };

		if (!state.remoteFound) {
			putHeaders["If-None-Match"] = "*";
		} else if (isStrongEtag(state.etag)) {
			putHeaders["If-Match"] = state.etag!.trim();
		} else {
			// Update without strong ETag: must back up exact rawText first, then verify unchanged before PUT.
			if (state.rawText === null) {
				errors.push(`写入${resourceLabel}失败: 缺少远端原始快照，已中止覆盖`);
				return false;
			}
			const ts = new Date().toISOString().replace(/[:.]/g, "-");
			const backupRel = `${backupRelPrefix}.backup-${ts}.json`;
			const backupUrl = joinWebDavUrl(baseUrl, remotePath, backupRel);
			let backupRes: Response;
			try {
				backupRes = await fetchImpl(backupUrl, {
					method: "PUT",
					headers: { ...headers, "Content-Type": "application/json" },
					body: state.rawText,
				});
			} catch (err) {
				errors.push(`备份${resourceLabel}失败，已中止覆盖: ${safeErrorMessage(err)}`);
				return false;
			}
			if (!backupRes.ok) {
				errors.push(`备份${resourceLabel}失败 (HTTP ${backupRes.status})，已中止覆盖`);
				return false;
			}

			warnings.push(`${resourceLabel}远程缺少强 ETag，已先创建备份 ${backupRel}`);

			// Pre-write re-GET check to detect concurrent modification
			let checkRes: Response;
			try {
				checkRes = await fetchImpl(url, { method: "GET", headers });
			} catch (err) {
				errors.push(`写入${resourceLabel}前校验远端状态失败，已中止覆盖: ${safeErrorMessage(err)}`);
				return false;
			}
			if (!checkRes.ok) {
				errors.push(`写入${resourceLabel}前校验远端状态失败 (HTTP ${checkRes.status})，已中止覆盖`);
				return false;
			}
			let latestRawText: string;
			try {
				latestRawText = await checkRes.text();
			} catch (err) {
				errors.push(`写入${resourceLabel}前读取远端内容失败，已中止覆盖: ${safeErrorMessage(err)}`);
				return false;
			}
			if (latestRawText !== state.rawText) {
				errors.push(`写入${resourceLabel}前检测到远端内容已变更，已中止覆盖以避免数据丢失`);
				return false;
			}
		}

		let putRes: Response;
		try {
			putRes = await fetchImpl(url, {
				method: "PUT",
				headers: putHeaders,
				body,
			});
		} catch (err) {
			errors.push(`写入${resourceLabel}失败: ${safeErrorMessage(err)}`);
			return false;
		}

		if (putRes.ok) {
			return true;
		}

		if (putRes.status === 412 && attempt === 0) {
			try {
				const refetched = await onConflictRefetch();
				state = refetched.state;
				body = refetched.body;
				continue;
			} catch (err) {
				errors.push(`同步${resourceLabel}冲突重试失败: ${safeErrorMessage(err)}`);
				return false;
			}
		}

		if (putRes.status === 412) {
			errors.push(`同步${resourceLabel}冲突 (HTTP 412)，重试后仍失败，已中止覆盖`);
		} else {
			errors.push(`同步${resourceLabel}失败: HTTP ${putRes.status}`);
		}
		return false;
	}

	return false;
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
	if (fs.existsSync(path.join(mgr.rootDir, "sync-mode.json")) || !opts?.settingsOverride?.baseUrl) {
		assertWebdavAllowed(mgr.rootDir, "syncLibraryWithWebDav");
	}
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
	const canPush = direction === "both" || direction === "push";
	const canPull = direction === "both" || direction === "pull";

	let pushed = 0;
	let pulled = 0;
	let skipped = 0;
	let coursesSynced: number | undefined;
	const errors: string[] = [];
	const warnings: string[] = [];

	if (canPush) {
		await ensureWebDavDir(baseUrl, remotePath, headers, fetchImpl, mgr.rootDir);
		await ensureWebDavDir(baseUrl, `${remotePath}/bundles`, headers, fetchImpl, mgr.rootDir);
		try {
			await fetchImpl(joinWebDavUrl(baseUrl, remotePath, "meta"), { method: "MKCOL", headers });
		} catch {
			// Ignore MKCOL errors; individual PUTs will report if server blocks writes.
		}
	}

	// 0. Sync Courses under <remotePath>/meta/courses.json BEFORE books & exams
	//    so courseSyncId -> courseId mapping is established before books/exams land.
	if (typeof mgr.store?.listCourses === "function") {
		try {
			const coursesUrl = joinWebDavUrl(baseUrl, remotePath, "meta/courses.json");
			const parseCoursesFile = (raw: unknown): WebDavRemoteCourse[] => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
					throw new Error("无效的远程课程列表格式");
				}
				const arr = (raw as { courses?: unknown }).courses;
				if (!Array.isArray(arr)) {
					throw new Error("无效的远程课程列表 courses 字段");
				}
				const out: WebDavRemoteCourse[] = [];
				for (const item of arr) {
					if (!item || typeof item !== "object" || Array.isArray(item)) continue;
					const rec = item as Record<string, unknown>;
					const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
					const syncId = typeof rec.syncId === "string" && rec.syncId.trim() ? rec.syncId.trim() : id;
					const name = typeof rec.name === "string" ? rec.name.trim() : "";
					if (!syncId || !name) continue;
					out.push({
						id: syncId,
						syncId,
						name,
						description: typeof rec.description === "string" ? rec.description : "",
						folderPath: typeof rec.folderPath === "string" ? rec.folderPath : "",
						createdAt: typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : new Date().toISOString(),
						updatedAt: typeof rec.updatedAt === "string" && rec.updatedAt ? rec.updatedAt : new Date().toISOString(),
					});
				}
				return out;
			};

			const fetchRemoteCourses = async (): Promise<{
				remoteFound: boolean;
				remoteCourses: WebDavRemoteCourse[];
				remoteTombstones: Record<string, string>;
				etag: string | null;
				rawText: string | null;
			}> => {
				const cRes = await fetchImpl(coursesUrl, { method: "GET", headers });
				if (cRes.status === 404) {
					return { remoteFound: false, remoteCourses: [], remoteTombstones: {}, etag: null, rawText: null };
				}
				if (!cRes.ok) {
					throw new Error(`读取远程课程列表失败: HTTP ${cRes.status}`);
				}
				const etag = getResponseEtag(cRes);
				const rawText = await cRes.text();
				let raw: unknown;
				try {
					raw = JSON.parse(rawText);
				} catch {
					throw new Error("远程课程列表 JSON 解析失败");
				}
				const remoteCourses = parseCoursesFile(raw);
				const remoteTombstones = parseRemoteTombstones(raw);
				return {
					remoteFound: true,
					remoteCourses,
					remoteTombstones,
					etag,
					rawText,
				};
			};

			const applyMergedCoursesLocally = (
				merged: WebDavRemoteCourse[],
				mergedTombstones: Record<string, string>,
			) => {
				const mergedSyncIds = new Set(merged.map((c) => c.syncId));
				for (const c of merged) {
					const existing = mgr.store.findCourseBySyncId?.(c.syncId) ?? mgr.store.getCourse?.(c.syncId) ?? null;
					if (!existing) {
						mgr.store.createCourse({
							id: c.syncId,
							syncId: c.syncId,
							name: c.name,
							description: c.description,
							folderPath: c.folderPath,
							createdAt: c.createdAt,
							updatedAt: c.updatedAt,
						});
					} else if (
						existing.name !== c.name ||
						existing.description !== c.description ||
						existing.folderPath !== c.folderPath ||
						(existing.syncId || existing.id) !== c.syncId ||
						c.updatedAt > existing.updatedAt
					) {
						mgr.store.updateCourse(existing.id, {
							name: c.name,
							description: c.description,
							folderPath: c.folderPath,
							syncId: c.syncId,
							updatedAt: c.updatedAt,
						});
					}
				}
				for (const localCourse of mgr.store.listCourses()) {
					const sid = localCourse.syncId || localCourse.id;
					if (!mergedSyncIds.has(sid) && mergedTombstones[sid]) {
						mgr.store.deleteCourse(localCourse.id, { recordTombstone: false });
					}
				}
				mgr.store.replaceDeletedCourseTombstones?.(mergedTombstones);
			};

			const localCourses = mgr.store.listCourses();
			const localCourseTombstones = mgr.store.listDeletedCourseTombstones?.() ?? {};
			let remoteCourseState = await fetchRemoteCourses();
			let courseMerge = mergeCourseRecords(
				localCourses,
				remoteCourseState.remoteCourses,
				localCourseTombstones,
				remoteCourseState.remoteTombstones,
			);

			if (courseMerge.changedLocal && canPull) {
				applyMergedCoursesLocally(courseMerge.merged, courseMerge.mergedTombstones);
			}

			const buildCoursesBody = (merged: WebDavRemoteCourse[], mergedTombstones: Record<string, string>) =>
				JSON.stringify(
					{
						version: 1,
						courses: merged,
						...(Object.keys(mergedTombstones).length > 0 ? { deleted: mergedTombstones } : {}),
					},
					null,
					2,
				);

			const hasCoursePayload = courseMerge.merged.length > 0 || Object.keys(courseMerge.mergedTombstones).length > 0;
			if (canPush && hasCoursePayload && (!remoteCourseState.remoteFound || courseMerge.changedRemote)) {
				await conditionalPutJson({
					url: coursesUrl,
					baseUrl,
					remotePath,
					backupRelPrefix: "meta/courses",
					resourceLabel: "课程列表",
					headers,
					fetchImpl,
					initialState: remoteCourseState,
					initialBody: buildCoursesBody(courseMerge.merged, courseMerge.mergedTombstones),
					onConflictRefetch: async () => {
						remoteCourseState = await fetchRemoteCourses();
						courseMerge = mergeCourseRecords(
							localCourses,
							remoteCourseState.remoteCourses,
							localCourseTombstones,
							remoteCourseState.remoteTombstones,
						);
						if (courseMerge.changedLocal && direction === "both") {
							applyMergedCoursesLocally(courseMerge.merged, courseMerge.mergedTombstones);
						}
						return {
							state: remoteCourseState,
							body: buildCoursesBody(courseMerge.merged, courseMerge.mergedTombstones),
						};
					},
					warnings,
					errors,
				});
			}
			coursesSynced = courseMerge.merged.length;
		} catch (err) {
			errors.push(`同步课程列表失败: ${safeErrorMessage(err)}`);
		}
	}

	const indexUrl = joinWebDavUrl(baseUrl, remotePath, "index.json");

	interface RemoteIndexState extends ConditionalRemoteState {
		index: WebDavRemoteIndex;
	}

	const fetchRemoteIndex = async (): Promise<RemoteIndexState> => {
		const idxRes = await fetchImpl(indexUrl, { method: "GET", headers });
		if (idxRes.status === 404) {
			return {
				remoteFound: false,
				etag: null,
				rawText: null,
				index: {
					schemaVersion: 1,
					items: {},
					updatedAt: new Date().toISOString(),
				},
			};
		}
		if (!idxRes.ok) {
			throw new Error(`读取远端索引失败: HTTP ${idxRes.status}`);
		}
		const etag = getResponseEtag(idxRes);
		const rawText = await idxRes.text();
		const parsed = parseWebDavRemoteIndex(rawText);
		return {
			remoteFound: true,
			etag,
			rawText,
			index: parsed,
		};
	};

	let indexValid = false;
	let remoteIndexState: RemoteIndexState = {
		remoteFound: false,
		etag: null,
		rawText: null,
		index: {
			schemaVersion: 1,
			items: {},
			updatedAt: new Date().toISOString(),
		},
	};

	try {
		remoteIndexState = await fetchRemoteIndex();
		indexValid = true;
	} catch (err) {
		errors.push(`读取远端索引失败: ${safeErrorMessage(err)}`);
		indexValid = false;
	}

	const pushedItems: Record<string, WebDavRemoteItem> = {};
	let metadataPushed = 0;
	let tombstonesChangedRemote = false;

	const courseSyncIdFor = (courseId: string | null): string | null => {
		if (!courseId) return null;
		if (typeof mgr.store?.getCourse !== "function") return courseId;
		const c = mgr.store.getCourse(courseId);
		return c ? (c.syncId ?? c.id) : courseId;
	};

	const localCourseIdForSyncId = (courseSyncId: string | null | undefined): string | null | undefined => {
		if (courseSyncId === undefined) return undefined;
		if (courseSyncId === null) return null;
		if (typeof mgr.store?.findCourseBySyncId !== "function") return undefined;
		const c = mgr.store.findCourseBySyncId(courseSyncId);
		return c ? c.id : undefined;
	};

	const itemMetaTimestamp = (item: WebDavRemoteItem): string =>
		item.metadataUpdatedAt || item.titleUpdatedAt || item.updatedAt || "";

	if (indexValid) {
		const localDocTombstones = typeof mgr.store?.listDeletedDocTombstones === "function"
			? mgr.store.listDeletedDocTombstones()
			: {};
		const remoteDeletedDocs = remoteIndexState.index.deletedDocs ?? {};
		const mergedDeletedDocs: Record<string, WebDavDeletedDocTombstone> = {};

		for (const sha of new Set([...Object.keys(remoteDeletedDocs), ...Object.keys(localDocTombstones)])) {
			const lt = localDocTombstones[sha];
			const rt = remoteDeletedDocs[sha];
			if (lt && rt) {
				mergedDeletedDocs[sha] = lt.deletedAt >= rt.deletedAt ? lt : rt;
			} else if (lt) {
				mergedDeletedDocs[sha] = lt;
			} else if (rt) {
				mergedDeletedDocs[sha] = rt;
			}
		}

		// Detect whether local tombstones need to be propagated to remote index.json
		for (const [sha, lt] of Object.entries(localDocTombstones)) {
			const rt = remoteDeletedDocs[sha];
			if (!rt || lt.deletedAt > rt.deletedAt) {
				tombstonesChangedRemote = true;
			}
			const existingRemoteItem = remoteIndexState.index.items[sha];
			if (existingRemoteItem && lt.deletedAt >= itemMetaTimestamp(existingRemoteItem)) {
				tombstonesChangedRemote = true;
			}
		}

		// Apply remote all-devices deletion tombstones locally before pushing/pulling
		if (canPull) {
			for (const [sha, rt] of Object.entries(remoteDeletedDocs)) {
				const lt = localDocTombstones[sha];
				if (!lt || rt.deletedAt > lt.deletedAt) {
					mgr.store.markDocDeletedTombstone?.(sha, { deletedAt: rt.deletedAt, docSyncId: rt.docSyncId });
				}
				const localDoc = mgr.store.findDocumentBySha256?.(sha) ?? null;
				if (localDoc && rt.deletedAt > localDoc.updatedAt) {
					if (typeof mgr.deleteDocument === "function") {
						await mgr.deleteDocument(localDoc.id, { scope: "all_devices", deletedAt: rt.deletedAt });
					}
				}
			}
		}

		// 1. Push local docs (full bundle or metadata-only update)
		if (canPush) {
			const localDocs = mgr.store.listDocuments();
			for (const doc of localDocs) {
				const tomb = mergedDeletedDocs[doc.sha256];
				if (tomb && tomb.deletedAt > doc.updatedAt) {
					skipped++;
					continue;
				}
				const remoteItem = remoteIndexState.index.items[doc.sha256];
				const docCourseSyncId = courseSyncIdFor(doc.courseId);
				const docSyncId = doc.sourceMeta?.originalDocId ?? doc.id;
				const shouldPushBundle = !remoteItem || (doc.parseStatus === "parsed" && remoteItem.parseStatus !== "parsed");
				if (shouldPushBundle) {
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
						const now = new Date().toISOString();
						const metaTs = doc.updatedAt || now;
						const newItem: WebDavRemoteItem = {
							sha256: doc.sha256,
							title: doc.title,
							parseStatus: doc.parseStatus,
							bundlePath: bundleRel,
							updatedAt: now,
							docSyncId,
							courseSyncId: docCourseSyncId,
							titleUpdatedAt: metaTs,
							metadataUpdatedAt: metaTs,
						};
						if (mergedDeletedDocs[doc.sha256] && mergedDeletedDocs[doc.sha256]!.deletedAt <= metaTs) {
							delete mergedDeletedDocs[doc.sha256];
						}
						remoteIndexState.index.items[doc.sha256] = newItem;
						pushedItems[doc.sha256] = newItem;
						pushed++;
					} catch (err) {
						errors.push(`推送《${doc.title}》失败: ${safeErrorMessage(err)}`);
					} finally {
						await fsp.rm(tmpZip, { force: true }).catch(() => {});
					}
					continue;
				}

				// Metadata-only update (e.g. textbook rename or course move) WITHOUT re-uploading .lhdoc.zip
				const remoteMetaTs = itemMetaTimestamp(remoteItem);
				const titleDiffers = doc.title !== remoteItem.title;
				const courseDiffers = (docCourseSyncId ?? null) !== (remoteItem.courseSyncId ?? null);
				if ((titleDiffers || courseDiffers) && doc.updatedAt > remoteMetaTs) {
					const updatedItem: WebDavRemoteItem = {
						...remoteItem,
						title: doc.title,
						docSyncId: remoteItem.docSyncId ?? docSyncId,
						courseSyncId: docCourseSyncId,
						titleUpdatedAt: titleDiffers ? doc.updatedAt : (remoteItem.titleUpdatedAt ?? remoteMetaTs),
						metadataUpdatedAt: doc.updatedAt,
					};
					remoteIndexState.index.items[doc.sha256] = updatedItem;
					pushedItems[doc.sha256] = updatedItem;
					metadataPushed++;
				} else {
					skipped++;
				}
			}
		}

		// 2. Pull remote docs (bundle pull or metadata-only pull, honoring local exclusions & tombstones)
		if (canPull) {
			const localExcluded = typeof mgr.store?.listLocalExcludedDocs === "function"
				? mgr.store.listLocalExcludedDocs()
				: {};
			for (const item of Object.values(remoteIndexState.index.items)) {
				const remoteMetaTs = itemMetaTimestamp(item);
				const tomb = mergedDeletedDocs[item.sha256];
				if (tomb && tomb.deletedAt >= remoteMetaTs) {
					skipped++;
					continue;
				}
				if (localExcluded[item.sha256]) {
					skipped++;
					continue;
				}

				const localDoc = mgr.store.findDocumentBySha256(item.sha256);
				const shouldPullBundle = !localDoc || (item.parseStatus === "parsed" && localDoc.parseStatus !== "parsed");
				if (shouldPullBundle) {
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
						if (imported.status === "skipped") {
							skipped++;
						} else {
							// Align imported doc title/courseId/updatedAt with latest index metadata (handles post-upload renames)
							const mappedCourseId = localCourseIdForSyncId(item.courseSyncId);
							const needsMetaAlign =
								(item.title && imported.document.title !== item.title) ||
								(mappedCourseId !== undefined && imported.document.courseId !== mappedCourseId) ||
								Boolean(item.metadataUpdatedAt);
							if (needsMetaAlign && typeof mgr.store?.updateDocument === "function") {
								mgr.store.updateDocument(imported.document.id, {
									...(item.title ? { title: item.title } : {}),
									...(mappedCourseId !== undefined ? { courseId: mappedCourseId } : {}),
									...(remoteMetaTs ? { updatedAt: remoteMetaTs } : {}),
								});
							}
							pulled++;
						}
					} catch (err) {
						errors.push(`拉取《${item.title}》失败: ${safeErrorMessage(err)}`);
					} finally {
						await fsp.rm(tmpZip, { force: true }).catch(() => {});
					}
					continue;
				}

				// Local doc exists and does not need bundle download -> apply newer remote metadata if changed
				const mappedCourseId = localCourseIdForSyncId(item.courseSyncId);
				const titleChanged = Boolean(item.title) && item.title !== localDoc.title;
				const courseChanged = mappedCourseId !== undefined && mappedCourseId !== localDoc.courseId;
				if ((titleChanged || courseChanged) && remoteMetaTs > localDoc.updatedAt) {
					mgr.store.updateDocument?.(localDoc.id, {
						...(titleChanged ? { title: item.title } : {}),
						...(courseChanged ? { courseId: mappedCourseId } : {}),
						updatedAt: remoteMetaTs,
					});
					pulled++;
				} else {
					skipped++;
				}
			}
		}

		// Only write index.json when push is allowed, index is valid, and we actually pushed content, metadata, or tombstones.
		if (canPush && (pushed > 0 || metadataPushed > 0 || tombstonesChangedRemote)) {
			const buildIndexBody = (baseIndex: WebDavRemoteIndex): string => {
				const mergedItems: Record<string, WebDavRemoteItem> = { ...baseIndex.items };
				for (const [sha, pushedItem] of Object.entries(pushedItems)) {
					const existing = mergedItems[sha];
					if (
						!existing ||
						(pushedItem.parseStatus === "parsed" && existing.parseStatus !== "parsed") ||
						itemMetaTimestamp(pushedItem) >= itemMetaTimestamp(existing)
					) {
						mergedItems[sha] = pushedItem;
					}
				}
				const finalDeletedDocs: Record<string, WebDavDeletedDocTombstone> = {
					...(baseIndex.deletedDocs ?? {}),
				};
				for (const [sha, tomb] of Object.entries(mergedDeletedDocs)) {
					const existing = finalDeletedDocs[sha];
					if (!existing || tomb.deletedAt > existing.deletedAt) {
						finalDeletedDocs[sha] = tomb;
					}
				}
				// Re-uploaded docs newer than a tombstone clear that tombstone; otherwise tombstone removes the item.
				for (const [sha, tomb] of Object.entries(finalDeletedDocs)) {
					const item = mergedItems[sha];
					if (!item) continue;
					if (tomb.deletedAt >= itemMetaTimestamp(item)) {
						delete mergedItems[sha];
					} else {
						delete finalDeletedDocs[sha];
					}
				}
				const nextIndex: WebDavRemoteIndex = {
					schemaVersion: 1,
					items: mergedItems,
					...(Object.keys(finalDeletedDocs).length > 0 ? { deletedDocs: finalDeletedDocs } : {}),
					updatedAt: new Date().toISOString(),
				};
				return JSON.stringify(nextIndex, null, 2);
			};

			await conditionalPutJson({
				url: indexUrl,
				baseUrl,
				remotePath,
				backupRelPrefix: "index",
				resourceLabel: "远端索引",
				headers,
				fetchImpl,
				initialState: remoteIndexState,
				initialBody: buildIndexBody(remoteIndexState.index),
				onConflictRefetch: async () => {
					const latest = await fetchRemoteIndex();
					return {
						state: latest,
						body: buildIndexBody(latest.index),
					};
				},
				warnings,
				errors,
			});
		}
	}

	const syncedAt = new Date().toISOString();
	let examsSynced: number | undefined;
	let zhCacheSynced: number | undefined;

	// 3. Sync Exams & zh-cn-ui model cache under <remotePath>/meta/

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
			const etag = getResponseEtag(exRes);
			const rawText = await exRes.text();
			let raw: unknown;
			try {
				raw = JSON.parse(rawText);
			} catch {
				throw new Error("远程考试日程 JSON 解析失败");
			}
			const parsed = parseExamsFile(raw);
			const remoteTombstones = parseRemoteTombstones(raw);
			return {
				remoteFound: true,
				remoteExams: parsed.exams,
				remoteTombstones,
				etag,
				rawText,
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

		if (mergeRes.changedLocal && canPull) {
			await writeLocalExamsAndTombstones(mergeRes.merged, mergeRes.mergedTombstones);
		}

		const buildExamsBody = (merged: ExamRecord[], mergedTombstones: Record<string, string>) =>
			JSON.stringify(
				{
					version: 1,
					exams: merged,
					...(Object.keys(mergedTombstones).length > 0 ? { deleted: mergedTombstones } : {}),
				},
				null,
				2,
			);

		const hasExamPayload = mergeRes.merged.length > 0 || Object.keys(mergeRes.mergedTombstones).length > 0;
		if (canPush && hasExamPayload && (!remoteState.remoteFound || mergeRes.changedRemote)) {
			await conditionalPutJson({
				url: examsUrl,
				baseUrl,
				remotePath,
				backupRelPrefix: "meta/exams",
				resourceLabel: "考试日程",
				headers,
				fetchImpl,
				initialState: remoteState,
				initialBody: buildExamsBody(mergeRes.merged, mergeRes.mergedTombstones),
				onConflictRefetch: async () => {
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
					return {
						state: remoteState,
						body: buildExamsBody(mergeRes.merged, mergeRes.mergedTombstones),
					};
				},
				warnings,
				errors,
			});
		}
		examsSynced = mergeRes.merged.length;
	} catch (err) {
		errors.push(`同步考试日程失败: ${safeErrorMessage(err)}`);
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
			const etag = getResponseEtag(cRes);
			const rawText = await cRes.text();
			let raw: unknown;
			try {
				raw = JSON.parse(rawText);
			} catch {
				throw new Error("远程汉化缓存 JSON 解析失败");
			}
			const remoteCache = parseCacheEntries(raw);
			return {
				remoteFound: true,
				remoteCache,
				etag,
				rawText,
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

		if (mergeRes.changedLocal && canPull) {
			await writeLocalCache(mergeRes.merged);
		}
		if (canPush && Object.keys(mergeRes.merged).length > 0 && (!remoteState.remoteFound || mergeRes.changedRemote)) {
			await conditionalPutJson({
				url: cacheUrl,
				baseUrl,
				remotePath,
				backupRelPrefix: "meta/zh-cn-ui-cache",
				resourceLabel: "汉化缓存",
				headers,
				fetchImpl,
				initialState: remoteState,
				initialBody: JSON.stringify({ version: 1, entries: mergeRes.merged }, null, 2),
				onConflictRefetch: async () => {
					remoteState = await fetchRemoteCache();
					mergeRes = mergeZhCacheEntries(localCache, remoteState.remoteCache);
					if (mergeRes.changedLocal && direction === "both") {
						await writeLocalCache(mergeRes.merged);
					}
					return {
						state: remoteState,
						body: JSON.stringify({ version: 1, entries: mergeRes.merged }, null, 2),
					};
				},
				warnings,
				errors,
			});
		}
		zhCacheSynced = Object.keys(mergeRes.merged).length;
	} catch (err) {
		errors.push(`同步汉化缓存失败: ${safeErrorMessage(err)}`);
	}

	if (errors.length === 0) {
		await writeWebDavSyncSettings({ lastSyncAt: syncedAt }, mgr.rootDir);
	}
	return {
		pushed,
		pulled,
		skipped,
		...(coursesSynced !== undefined ? { coursesSynced } : {}),
		examsSynced,
		zhCacheSynced,
		errors,
		...(warnings.length > 0 ? { warnings } : {}),
		syncedAt,
	};
}
