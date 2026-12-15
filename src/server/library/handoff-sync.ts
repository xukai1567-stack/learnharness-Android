/**
 * Sync 2.0 Phase 2 — Per-device incremental WebDAV handoff sync (`handoff/v1/`).
 *
 * Isolates all Sync 2.0 traffic under `<remotePath>/handoff/v1/`:
 *   - `banks/<bankHash>.json`                  (immutable bank snapshot, uploaded once via If-None-Match: *)
 *   - `devices/<deviceId>/events/<seq>.json`   (immutable incremental outbox event batch)
 *   - `devices/<deviceId>/manifest.json`       (per-device latest seq, bankRefs, checkpoints, reading positions)
 *   - `devices/registry.json`                  (device discovery without requiring WebDAV PROPFIND)
 *
 * Never touches legacy `index.json` / `bundles/` / `meta/` files and never uploads raw SQLite DBs,
 * API keys, WebDAV passwords, or cookies.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LIBRARY_DIR } from "../../../config.ts";
import { assertWebdavAllowed } from "./sync-mode.ts";
import type {
	QdvlCheckpoint,
	QdvlHandoffSuggestion,
	QdvlImportAnomaly,
	QdvlImportCounts,
	QdvlOutboxEvent,
	QdvlParsedQuestion,
	QdvlReadingPosition,
} from "../../core/qdvl/index.ts";
import type { WebDavAuth } from "../../store/auth.ts";
import type { QdvlStore } from "../../store/qdvl.ts";
import { getQdvlStore } from "../qdvl.ts";
import {
	ensureWebDavDir,
	isStrongEtag,
	normalizeWebDavBaseUrl,
	readWebDavAuth,
	readWebDavSyncSettings,
	sanitizeWebDavRemotePath,
	type WebDavSyncSettings,
} from "./webdav.ts";

// ─── Constants & Types ────────────────────────────────────────────────────────

const HANDOFF_ROOT_REL = "handoff/v1";
const PBKDF2_ITERATIONS = 100_000;
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;
const SALT_BYTES = 16;

export interface EncryptedHandoffEnvelope {
	encrypted: true;
	alg: "aes-256-gcm";
	kdf: "pbkdf2-sha256";
	iterations: number;
	salt: string;
	iv: string;
	tag: string;
	ciphertext: string;
}

export interface HandoffBankRef {
	bankHash: string;
	courseId: string;
	title: string;
	questionCount: number;
	updatedAt: string;
}

export interface HandoffBankSnapshot {
	schemaVersion: 1;
	bankHash: string;
	courseId: string;
	title: string;
	declaredCount?: number;
	counts: QdvlImportCounts;
	anomalies: QdvlImportAnomaly[];
	questions: QdvlParsedQuestion[];
	createdAt: string;
}

export interface HandoffEventBatch {
	schemaVersion: 1;
	deviceId: string;
	deviceLabel: string;
	fromSeq: number;
	toSeq: number;
	events: QdvlOutboxEvent[];
	createdAt: string;
}

export interface HandoffCheckpointSummary {
	courseId: string;
	workspaceId: string;
	title: string;
	currentQuestionId: string | null;
	questionFingerprint?: string | null;
	originalNo?: string | null;
	section?: string | null;
	mode: QdvlCheckpoint["mode"];
	step: QdvlCheckpoint["step"];
	masked: boolean;
	hintLevel: number;
	revision: number;
	updatedAt: string;
}

export interface HandoffDeviceManifest {
	schemaVersion: 1;
	deviceId: string;
	deviceLabel: string;
	lastSeq: number;
	eventBatches: number[];
	bankRefs: HandoffBankRef[];
	qdvlCheckpoints: HandoffCheckpointSummary[];
	readingPositions: QdvlReadingPosition[];
	updatedAt: string;
}

export interface HandoffDeviceRegistry {
	schemaVersion: 1;
	devices: Record<string, { deviceLabel: string; updatedAt: string }>;
	updatedAt: string;
}

export interface HandoffSyncOptions {
	direction?: "both" | "push" | "pull";
	qdvlStore?: QdvlStore;
	rootDir?: string;
	settingsOverride?: Partial<WebDavSyncSettings>;
	authOverride?: Partial<WebDavAuth>;
	encryptionPassphrase?: string;
	fetchImpl?: typeof fetch;
	maxBatchEvents?: number;
}

export interface HandoffSyncReport {
	ok: boolean;
	deviceId: string;
	deviceLabel: string;
	pushedEvents: number;
	pulledEvents: number;
	uploadedBanks: number;
	downloadedBanks: number;
	pendingOutboxCount: number;
	suggestions: QdvlHandoffSuggestion[];
	lastCheckedAt: string;
	errors: string[];
}

export interface HandoffStatusSnapshot {
	configured: boolean;
	deviceId: string;
	deviceLabel: string;
	pendingOutboxCount: number;
	suggestions: QdvlHandoffSuggestion[];
	lastCheckedAt: string | null;
}

// ─── Client-Side AES-256-GCM Encryption ──────────────────────────────────────

export function encryptHandoffPayload(plaintext: string, passphrase: string): string {
	if (!passphrase) {
		throw new Error("加密口令不能为空");
	}
	const salt = crypto.randomBytes(SALT_BYTES);
	const iv = crypto.randomBytes(AES_IV_BYTES);
	const key = crypto.pbkdf2Sync(passphrase, salt, PBKDF2_ITERATIONS, AES_KEY_BYTES, "sha256");
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	const envelope: EncryptedHandoffEnvelope = {
		encrypted: true,
		alg: "aes-256-gcm",
		kdf: "pbkdf2-sha256",
		iterations: PBKDF2_ITERATIONS,
		salt: salt.toString("base64"),
		iv: iv.toString("base64"),
		tag: tag.toString("base64"),
		ciphertext: encrypted.toString("base64"),
	};
	return JSON.stringify(envelope);
}

export function decryptHandoffPayload(raw: string, passphrase?: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return raw;
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.encrypted !== true) {
		return raw;
	}
	if (obj.alg !== "aes-256-gcm" || obj.kdf !== "pbkdf2-sha256") {
		throw new Error(`不支持的远端加密算法: ${String(obj.alg)} / ${String(obj.kdf)}`);
	}
	if (!passphrase) {
		throw new Error("远端手递数据已加密，请提供解密口令");
	}
	const iterations = typeof obj.iterations === "number" && obj.iterations >= 10_000
		? Math.min(obj.iterations, 2_000_000)
		: PBKDF2_ITERATIONS;
	const salt = Buffer.from(String(obj.salt ?? ""), "base64");
	const iv = Buffer.from(String(obj.iv ?? ""), "base64");
	const tag = Buffer.from(String(obj.tag ?? ""), "base64");
	const ciphertext = Buffer.from(String(obj.ciphertext ?? ""), "base64");
	const key = crypto.pbkdf2Sync(passphrase, salt, iterations, AES_KEY_BYTES, "sha256");
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	return decrypted.toString("utf8");
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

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

function safeErrorMessage(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.replace(/Authorization\s*:\s*[^\s,;]+(\s+[^\s,;]+)?/gi, "Authorization: [redacted]").slice(0, 300);
}

function getResponseEtag(res: Response): string | null {
	return res.headers?.get?.("etag") || res.headers?.get?.("ETag") || null;
}

function safePathSegment(raw: string, fallbackPrefix: string): string {
	const trimmed = raw.trim();
	if (/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed) && !trimmed.includes("..")) {
		return trimmed;
	}
	return `${fallbackPrefix}_${crypto.createHash("sha256").update(trimmed || fallbackPrefix).digest("hex").slice(0, 24)}`;
}

function encodeJsonPayload(data: unknown, passphrase?: string): string {
	const json = JSON.stringify(data);
	return passphrase ? encryptHandoffPayload(json, passphrase) : json;
}

function decodeJsonPayload<T>(rawText: string, passphrase?: string): T {
	const plaintext = decryptHandoffPayload(rawText, passphrase);
	return JSON.parse(plaintext) as T;
}

function computeBankHash(importHash: string | undefined | null, courseId: string, fingerprints: string[]): string {
	if (importHash && /^[a-zA-Z0-9._-]{6,128}$/.test(importHash.trim()) && !importHash.includes("..")) {
		return importHash.trim();
	}
	return crypto
		.createHash("sha256")
		.update(`${courseId}\n${fingerprints.join("\n")}`)
		.digest("hex");
}

function buildStepDetail(cp: HandoffCheckpointSummary): string {
	const qPart = cp.originalNo ? `第 ${cp.originalNo} 题` : "继续刷题";
	if (cp.masked && cp.step === "recall") return `${qPart}（遮图回忆）`;
	if (cp.masked) return `${qPart}（遮图）`;
	if (cp.step === "feedback") return `${qPart}（解析复盘）`;
	if (cp.step === "answer") return `${qPart}（作答中）`;
	return qPart;
}

// ─── In-memory Status Cache (per deviceId) ───────────────────────────────────

const statusCache = new Map<string, { suggestions: QdvlHandoffSuggestion[]; lastCheckedAt: string }>();

export function getHandoffStatus(opts?: { qdvlStore?: QdvlStore; rootDir?: string }): HandoffStatusSnapshot {
	const rootDir = opts?.rootDir ?? LIBRARY_DIR;
	const store = opts?.qdvlStore ?? getQdvlStore(rootDir);
	const { deviceId, deviceLabel } = store.getSyncDeviceInfo();
	const settings = readWebDavSyncSettings(rootDir);
	const cached = statusCache.get(deviceId);
	return {
		configured: Boolean(settings.baseUrl),
		deviceId,
		deviceLabel,
		pendingOutboxCount: store.countPendingOutboxEvents(),
		suggestions: cached?.suggestions ?? [],
		lastCheckedAt: cached?.lastCheckedAt ?? null,
	};
}

// ─── Registry Merge Helper ───────────────────────────────────────────────────

async function registerDeviceInRegistry(opts: {
	baseUrl: string;
	remotePath: string;
	headers: Record<string, string>;
	fetchImpl: typeof fetch;
	deviceId: string;
	deviceLabel: string;
	updatedAt: string;
	passphrase?: string;
}): Promise<{ ok: boolean; error?: string }> {
	const { baseUrl, remotePath, headers, fetchImpl, deviceId, deviceLabel, updatedAt, passphrase } = opts;
	const registryUrl = joinWebDavUrl(baseUrl, remotePath, `${HANDOFF_ROOT_REL}/devices/registry.json`);

	for (let attempt = 0; attempt < 3; attempt++) {
		let existing: HandoffDeviceRegistry = {
			schemaVersion: 1,
			devices: {},
			updatedAt,
		};
		let found = false;
		let etag: string | null = null;

		try {
			const getRes = await fetchImpl(registryUrl, { method: "GET", headers });
			if (getRes.status === 404) {
				found = false;
			} else if (getRes.ok) {
				found = true;
				etag = getResponseEtag(getRes);
				const text = await getRes.text();
				if (text.trim()) {
					const parsed = decodeJsonPayload<Partial<HandoffDeviceRegistry>>(text, passphrase);
					if (parsed && typeof parsed === "object" && parsed.devices && typeof parsed.devices === "object") {
						existing = {
							schemaVersion: 1,
							devices: { ...parsed.devices },
							updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : updatedAt,
						};
					}
				}
			} else {
				return { ok: false, error: `读取设备注册表失败 (HTTP ${getRes.status})` };
			}
		} catch (err) {
			return { ok: false, error: `读取设备注册表异常: ${safeErrorMessage(err)}` };
		}

		const nextRegistry: HandoffDeviceRegistry = {
			schemaVersion: 1,
			devices: {
				...existing.devices,
				[deviceId]: { deviceLabel, updatedAt },
			},
			updatedAt,
		};

		const putHeaders: Record<string, string> = {
			...headers,
			"Content-Type": "application/json",
		};
		if (!found) {
			putHeaders["If-None-Match"] = "*";
		} else if (isStrongEtag(etag)) {
			putHeaders["If-Match"] = etag!.trim();
		}

		try {
			const putRes = await fetchImpl(registryUrl, {
				method: "PUT",
				headers: putHeaders,
				body: encodeJsonPayload(nextRegistry, passphrase),
			});
			if (putRes.status === 412 && attempt < 2) {
				continue;
			}
			if (!putRes.ok) {
				return { ok: false, error: `更新设备注册表失败 (HTTP ${putRes.status})` };
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, error: `更新设备注册表异常: ${safeErrorMessage(err)}` };
		}
	}

	return { ok: false, error: "更新设备注册表冲突重试耗尽" };
}

// ─── Local State Snapshot Builders ───────────────────────────────────────────

function collectLocalBanksAndCheckpoints(qdvlStore: QdvlStore): {
	banks: Array<{ ref: HandoffBankRef; snapshot: HandoffBankSnapshot }>;
	checkpoints: HandoffCheckpointSummary[];
} {
	const workspaces = qdvlStore.listWorkspaces();
	const banks: Array<{ ref: HandoffBankRef; snapshot: HandoffBankSnapshot }> = [];
	const checkpoints: HandoffCheckpointSummary[] = [];

	for (const ws of workspaces) {
		const questions = qdvlStore.listQuestions(ws.id);
		const latestRev = qdvlStore.getLatestBankRev(ws.id);

		if (questions.length > 0) {
			const bankHash = computeBankHash(
				latestRev?.importHash,
				ws.courseId,
				questions.map((q) => q.fingerprint),
			);
			const parsedQuestions: QdvlParsedQuestion[] = questions.map((q) => ({
				fingerprint: q.fingerprint,
				section: q.section,
				originalNo: q.originalNo,
				lineStart: q.lineStart,
				lineEnd: q.lineEnd,
				raw: q.raw,
				stem: q.stem,
				type: q.type,
				options: q.options,
				claims: q.claims,
				status: q.status,
				...(q.statusReason ? { statusReason: q.statusReason } : {}),
			}));
			const counts: QdvlImportCounts = latestRev?.counts ?? {
				total: questions.length,
				gradable: questions.filter((q) => q.status === "gradable").length,
				practiceOnly: questions.filter((q) => q.status === "practice_only").length,
				needsReview: questions.filter((q) => q.status === "needs_review").length,
				unparsed: questions.filter((q) => q.status === "unparsed").length,
			};
			const snapshot: HandoffBankSnapshot = {
				schemaVersion: 1,
				bankHash,
				courseId: ws.courseId,
				title: ws.title || ws.courseId,
				...(latestRev?.declaredCount != null ? { declaredCount: latestRev.declaredCount } : {}),
				counts,
				anomalies: latestRev?.anomalies ?? [],
				questions: parsedQuestions,
				createdAt: latestRev?.createdAt ?? ws.updatedAt,
			};
			banks.push({
				ref: {
					bankHash,
					courseId: ws.courseId,
					title: ws.title || ws.courseId,
					questionCount: questions.length,
					updatedAt: latestRev?.createdAt ?? ws.updatedAt,
				},
				snapshot,
			});
		}

		const cp = qdvlStore.getCheckpoint(ws.id);
		if (cp) {
			const currentQ = cp.currentQuestionId
				? questions.find((q) => q.id === cp.currentQuestionId) ?? null
				: null;
			checkpoints.push({
				courseId: ws.courseId,
				workspaceId: ws.id,
				title: ws.title || ws.courseId,
				currentQuestionId: cp.currentQuestionId,
				questionFingerprint: currentQ?.fingerprint ?? null,
				originalNo: currentQ?.originalNo ?? null,
				section: currentQ?.section ?? null,
				mode: cp.mode,
				step: cp.step,
				masked: cp.masked,
				hintLevel: cp.hintLevel,
				revision: cp.revision ?? 0,
				updatedAt: cp.updatedAt,
			});
		}
	}

	return { banks, checkpoints };
}

// ─── Main Sync Entrypoint ────────────────────────────────────────────────────

export interface RemoteReadingPositionMappingInput {
	docSha256: string;
	docTitle: string;
	courseId?: string | null;
	courseSyncId?: string | null;
	courseName?: string | null;
}

export interface LocalDocCandidate {
	docId: string;
	docSha256: string;
	docTitle: string;
	courseId: string;
	courseSyncId?: string | null;
	courseName?: string | null;
}

export interface RemoteReadingPositionMappingResult {
	status: "mapped" | "needsCourseMapping" | "unmatched";
	localDocId?: string;
	localCourseId?: string;
	courseSyncId?: string;
	candidates?: Array<{ courseId: string; courseName: string; docId: string }>;
}

/**
 * Resolve a remote reading position to a local docId without ever writing
 * the peer's docId directly into the local database.
 */
export function resolveRemoteReadingPositionMapping(
	remote: RemoteReadingPositionMappingInput,
	localDocs: LocalDocCandidate[],
): RemoteReadingPositionMappingResult {
	const sha = remote.docSha256.trim().toLowerCase();
	const courseSyncId = remote.courseSyncId?.trim() || "";
	const shaMatches = localDocs.filter((d) => d.docSha256.trim().toLowerCase() === sha);
	if (shaMatches.length === 0) {
		return { status: "unmatched" };
	}

	if (courseSyncId) {
		const exactCourse = shaMatches.find((d) => (d.courseSyncId?.trim() || "") === courseSyncId);
		if (exactCourse) {
			return {
				status: "mapped",
				localDocId: exactCourse.docId,
				localCourseId: exactCourse.courseId,
				courseSyncId,
			};
		}
		if (remote.courseName?.trim()) {
			const sameName = shaMatches.filter(
				(d) => (d.courseName?.trim() || "") === remote.courseName!.trim(),
			);
			if (sameName.length > 0) {
				return {
					status: "needsCourseMapping",
					courseSyncId,
					candidates: sameName.map((d) => ({
						courseId: d.courseId,
						courseName: d.courseName?.trim() || d.courseId,
						docId: d.docId,
					})),
				};
			}
		}
	}

	// Legacy SHA-only link resolution when no courseSyncId conflict exists
	if (shaMatches.length === 1) {
		const only = shaMatches[0]!;
		return {
			status: "mapped",
			localDocId: only.docId,
			localCourseId: only.courseId,
			...(only.courseSyncId ? { courseSyncId: only.courseSyncId } : {}),
		};
	}

	return {
		status: "needsCourseMapping",
		...(courseSyncId ? { courseSyncId } : {}),
		candidates: shaMatches.map((d) => ({
			courseId: d.courseId,
			courseName: d.courseName?.trim() || d.courseId,
			docId: d.docId,
		})),
	};
}

export async function syncHandoffWithWebDav(opts: HandoffSyncOptions = {}): Promise<HandoffSyncReport> {
	const direction = opts.direction ?? "both";
	const rootDir = opts.rootDir ?? LIBRARY_DIR;
	const hasExplicitModeFile = fs.existsSync(path.join(rootDir, "sync-mode.json"));
	if (hasExplicitModeFile || !opts.settingsOverride?.baseUrl) {
		assertWebdavAllowed(rootDir, "syncHandoffWithWebDav");
	}
	const qdvlStore = opts.qdvlStore ?? getQdvlStore(rootDir);
	const fetchImpl = opts.fetchImpl ?? fetch;
	const passphrase = opts.encryptionPassphrase?.trim() || undefined;
	const { deviceId, deviceLabel } = qdvlStore.getSyncDeviceInfo();
	const safeDevId = safePathSegment(deviceId, "dev");
	const lastCheckedAt = new Date().toISOString();

	const errors: string[] = [];
	let pushedEvents = 0;
	let pulledEvents = 0;
	let uploadedBanks = 0;
	let downloadedBanks = 0;
	const suggestions: QdvlHandoffSuggestion[] = [];

	const savedSettings = readWebDavSyncSettings(rootDir);
	const baseUrl = normalizeWebDavBaseUrl(opts.settingsOverride?.baseUrl ?? savedSettings.baseUrl);
	const remotePath = sanitizeWebDavRemotePath(opts.settingsOverride?.remotePath ?? savedSettings.remotePath);
	const username = opts.settingsOverride?.username ?? opts.authOverride?.username ?? savedSettings.username;
	const savedAuth = readWebDavAuth();
	const password = opts.authOverride?.password ?? savedAuth.password ?? "";

	if (!baseUrl) {
		return {
			ok: false,
			deviceId,
			deviceLabel,
			pushedEvents: 0,
			pulledEvents: 0,
			uploadedBanks: 0,
			downloadedBanks: 0,
			pendingOutboxCount: qdvlStore.countPendingOutboxEvents(),
			suggestions: [],
			lastCheckedAt,
			errors: ["尚未配置 WebDAV 服务器地址"],
		};
	}

	const headers = buildAuthHeader(username, password);
	const shouldPush = direction === "both" || direction === "push";
	const shouldPull = direction === "both" || direction === "pull";

	// ── 1. PUSH FLOW ──────────────────────────────────────────────────────────
	if (shouldPush) {
		const pendingEvents = qdvlStore.listPendingOutboxEvents(opts.maxBatchEvents ?? 200);
		const { banks, checkpoints } = collectLocalBanksAndCheckpoints(qdvlStore);
		const readingPositions = qdvlStore.listReadingPositions();

		const ownManifestRel = `${HANDOFF_ROOT_REL}/devices/${safeDevId}/manifest.json`;
		const ownManifestUrl = joinWebDavUrl(baseUrl, remotePath, ownManifestRel);

		let prevManifest: HandoffDeviceManifest | null = null;
		let prevManifestFetchOk = true;
		try {
			const res = await fetchImpl(ownManifestUrl, { method: "GET", headers });
			if (res.ok) {
				const text = await res.text();
				if (text.trim()) {
					prevManifest = decodeJsonPayload<HandoffDeviceManifest>(text, passphrase);
				}
			} else if (res.status !== 404) {
				prevManifestFetchOk = false;
				errors.push(`读取本机远端清单失败 (HTTP ${res.status})`);
			}
		} catch (err) {
			prevManifestFetchOk = false;
			errors.push(`读取本机远端清单异常: ${safeErrorMessage(err)}`);
		}

		const prevBankHashes = new Set((prevManifest?.bankRefs ?? []).map((b) => b.bankHash));
		const newBanks = banks.filter((b) => !prevBankHashes.has(b.ref.bankHash));
		const needsPush =
			pendingEvents.length > 0 ||
			newBanks.length > 0 ||
			(!prevManifest && (banks.length > 0 || checkpoints.length > 0 || readingPositions.length > 0));

		if (prevManifestFetchOk && needsPush) {
			let pushFailed = false;

			// Ensure WebDAV directories exist for push
			try {
				await ensureWebDavDir(baseUrl, `${remotePath}/${HANDOFF_ROOT_REL}/banks`, headers, fetchImpl, rootDir);
				await ensureWebDavDir(
					baseUrl,
					`${remotePath}/${HANDOFF_ROOT_REL}/devices/${safeDevId}/events`,
					headers,
					fetchImpl,
					rootDir,
				);
			} catch (err) {
				pushFailed = true;
				errors.push(`创建远端手递目录失败: ${safeErrorMessage(err)}`);
			}

			// Upload immutable bank snapshots (If-None-Match: *)
			if (!pushFailed) {
				for (const { ref, snapshot } of newBanks) {
					const bankUrl = joinWebDavUrl(
						baseUrl,
						remotePath,
						`${HANDOFF_ROOT_REL}/banks/${safePathSegment(ref.bankHash, "bank")}.json`,
					);
					try {
						const res = await fetchImpl(bankUrl, {
							method: "PUT",
							headers: {
								...headers,
								"Content-Type": "application/json",
								"If-None-Match": "*",
							},
							body: encodeJsonPayload(snapshot, passphrase),
						});
						if (res.status === 412) {
							// Already uploaded by this or another device — immutable, skip cleanly.
							continue;
						}
						if (!res.ok) {
							pushFailed = true;
							errors.push(`上传题库快照失败 (${ref.bankHash}): HTTP ${res.status}`);
							break;
						}
						uploadedBanks++;
					} catch (err) {
						pushFailed = true;
						errors.push(`上传题库快照异常 (${ref.bankHash}): ${safeErrorMessage(err)}`);
						break;
					}
				}
			}

			// Upload incremental event batch FIRST, verify res.ok
			let batchMaxSeq: number | null = null;
			if (!pushFailed && pendingEvents.length > 0) {
				const fromSeq = pendingEvents[0]!.seq;
				const toSeq = pendingEvents[pendingEvents.length - 1]!.seq;
				const batch: HandoffEventBatch = {
					schemaVersion: 1,
					deviceId,
					deviceLabel,
					fromSeq,
					toSeq,
					events: pendingEvents,
					createdAt: lastCheckedAt,
				};
				const eventUrl = joinWebDavUrl(
					baseUrl,
					remotePath,
					`${HANDOFF_ROOT_REL}/devices/${safeDevId}/events/${toSeq}.json`,
				);
				try {
					const res = await fetchImpl(eventUrl, {
						method: "PUT",
						headers: { ...headers, "Content-Type": "application/json" },
						body: encodeJsonPayload(batch, passphrase),
					});
					if (!res.ok) {
						pushFailed = true;
						errors.push(`上传学习事件批次失败 (seq ${toSeq}): HTTP ${res.status}`);
					} else {
						batchMaxSeq = toSeq;
					}
				} catch (err) {
					pushFailed = true;
					errors.push(`上传学习事件批次异常 (seq ${toSeq}): ${safeErrorMessage(err)}`);
				}
			}

			// Upload manifest SECOND, verify res.ok
			if (!pushFailed) {
				const prevBatches = Array.isArray(prevManifest?.eventBatches) ? prevManifest!.eventBatches : [];
				const nextBatches = batchMaxSeq !== null
					? Array.from(new Set([...prevBatches, batchMaxSeq])).sort((a, b) => a - b)
					: prevBatches;
				const nextLastSeq = Math.max(prevManifest?.lastSeq ?? 0, batchMaxSeq ?? 0);

				const manifest: HandoffDeviceManifest = {
					schemaVersion: 1,
					deviceId,
					deviceLabel,
					lastSeq: nextLastSeq,
					eventBatches: nextBatches,
					bankRefs: banks.map((b) => b.ref),
					qdvlCheckpoints: checkpoints,
					readingPositions,
					updatedAt: lastCheckedAt,
				};

				try {
					const res = await fetchImpl(ownManifestUrl, {
						method: "PUT",
						headers: { ...headers, "Content-Type": "application/json" },
						body: encodeJsonPayload(manifest, passphrase),
					});
					if (!res.ok) {
						pushFailed = true;
						errors.push(`上传设备清单失败: HTTP ${res.status}`);
					}
				} catch (err) {
					pushFailed = true;
					errors.push(`上传设备清单异常: ${safeErrorMessage(err)}`);
				}
			}

			// Register device in devices/registry.json
			if (!pushFailed) {
				const regResult = await registerDeviceInRegistry({
					baseUrl,
					remotePath,
					headers,
					fetchImpl,
					deviceId,
					deviceLabel,
					updatedAt: lastCheckedAt,
					passphrase,
				});
				if (!regResult.ok) {
					pushFailed = true;
					errors.push(regResult.error ?? "更新设备注册表失败");
				}
			}

			// ONLY after bank uploads, event batch PUT, manifest PUT, and registry update ALL succeeded:
			if (!pushFailed && batchMaxSeq !== null) {
				qdvlStore.markOutboxAcked(batchMaxSeq);
				pushedEvents = pendingEvents.length;
			}
		}
	}

	// ── 2. PULL FLOW (zero writes when direction === "pull") ──────────────────
	if (shouldPull) {
		const registryUrl = joinWebDavUrl(baseUrl, remotePath, `${HANDOFF_ROOT_REL}/devices/registry.json`);
		let registry: HandoffDeviceRegistry | null = null;
		try {
			const res = await fetchImpl(registryUrl, { method: "GET", headers });
			if (res.status === 404) {
				// Legacy server without handoff/v1/ or no peers yet — zero errors, zero writes!
				registry = null;
			} else if (!res.ok) {
				errors.push(`读取远端设备注册表失败 (HTTP ${res.status})`);
			} else {
				const text = await res.text();
				if (text.trim()) {
					registry = decodeJsonPayload<HandoffDeviceRegistry>(text, passphrase);
				}
			}
		} catch (err) {
			errors.push(`读取远端设备注册表异常: ${safeErrorMessage(err)}`);
		}

		if (registry && registry.devices && typeof registry.devices === "object") {
			const peerEntries = Object.entries(registry.devices).filter(([peerId]) => peerId !== deviceId);

			for (const [peerId, peerMeta] of peerEntries) {
				const safePeerId = safePathSegment(peerId, "dev");
				const peerManifestUrl = joinWebDavUrl(
					baseUrl,
					remotePath,
					`${HANDOFF_ROOT_REL}/devices/${safePeerId}/manifest.json`,
				);

				let peerManifest: HandoffDeviceManifest | null = null;
				try {
					const res = await fetchImpl(peerManifestUrl, { method: "GET", headers });
					if (res.status === 404) continue;
					if (!res.ok) {
						errors.push(`读取对端设备清单失败 (${peerId}): HTTP ${res.status}`);
						continue;
					}
					const text = await res.text();
					if (!text.trim()) continue;
					peerManifest = decodeJsonPayload<HandoffDeviceManifest>(text, passphrase);
				} catch (err) {
					errors.push(`读取对端设备清单异常 (${peerId}): ${safeErrorMessage(err)}`);
					continue;
				}

				if (!peerManifest) continue;
				const peerLabel = peerManifest.deviceLabel || peerMeta?.deviceLabel || peerId;

				// 2a. Download any missing bank snapshots BEFORE applying events
				const existingWorkspaces = qdvlStore.listWorkspaces();
				const existingBankHashesByCourse = new Map<string, Set<string>>();
				for (const ws of existingWorkspaces) {
					const rev = qdvlStore.getLatestBankRev(ws.id);
					if (rev?.importHash) {
						const set = existingBankHashesByCourse.get(ws.courseId) ?? new Set<string>();
						set.add(rev.importHash);
						set.add(safePathSegment(rev.importHash, "bank"));
						existingBankHashesByCourse.set(ws.courseId, set);
					}
				}

				let bankDownloadFailed = false;
				for (const bankRef of peerManifest.bankRefs ?? []) {
					const knownHashes = existingBankHashesByCourse.get(bankRef.courseId);
					if (knownHashes?.has(bankRef.bankHash)) continue;

					const bankUrl = joinWebDavUrl(
						baseUrl,
						remotePath,
						`${HANDOFF_ROOT_REL}/banks/${safePathSegment(bankRef.bankHash, "bank")}.json`,
					);
					try {
						const res = await fetchImpl(bankUrl, { method: "GET", headers });
						if (!res.ok) {
							errors.push(`下载题库快照失败 (${bankRef.bankHash}): HTTP ${res.status}`);
							bankDownloadFailed = true;
							continue;
						}
						const text = await res.text();
						const snapshot = decodeJsonPayload<HandoffBankSnapshot>(text, passphrase);
						if (!snapshot || !Array.isArray(snapshot.questions)) {
							errors.push(`题库快照格式无效 (${bankRef.bankHash})`);
							bankDownloadFailed = true;
							continue;
						}
						const ws = qdvlStore.getOrCreateWorkspace(snapshot.courseId, null, snapshot.title);
						qdvlStore.confirmImport(ws.id, {
							importHash: snapshot.bankHash,
							questions: snapshot.questions,
							counts: snapshot.counts,
							anomalies: snapshot.anomalies ?? [],
							...(snapshot.declaredCount != null ? { declaredCount: snapshot.declaredCount } : {}),
						});
						const set = existingBankHashesByCourse.get(snapshot.courseId) ?? new Set<string>();
						set.add(snapshot.bankHash);
						existingBankHashesByCourse.set(snapshot.courseId, set);
						downloadedBanks++;
					} catch (err) {
						errors.push(`下载题库快照异常 (${bankRef.bankHash}): ${safeErrorMessage(err)}`);
						bankDownloadFailed = true;
					}
				}

				// 2b. Pull and apply unseen event batches in ascending order
				const cursor = qdvlStore.getPeerCursor(peerId);
				const conflictCourses = new Set<string>();

				if (!bankDownloadFailed && peerManifest.lastSeq > cursor) {
					const batchesToFetch =
						Array.isArray(peerManifest.eventBatches) && peerManifest.eventBatches.length > 0
							? peerManifest.eventBatches.filter((seq) => seq > cursor).sort((a, b) => a - b)
							: [peerManifest.lastSeq];

					let currentCursor = cursor;
					for (const batchSeq of batchesToFetch) {
						const eventUrl = joinWebDavUrl(
							baseUrl,
							remotePath,
							`${HANDOFF_ROOT_REL}/devices/${safePeerId}/events/${batchSeq}.json`,
						);
						try {
							const res = await fetchImpl(eventUrl, { method: "GET", headers });
							if (res.status === 404) {
								errors.push(`对端事件批次缺失 (${peerId} seq ${batchSeq}): HTTP 404`);
								break;
							}
							if (!res.ok) {
								errors.push(`读取对端事件批次失败 (${peerId} seq ${batchSeq}): HTTP ${res.status}`);
								break;
							}
							const text = await res.text();
							const batch = decodeJsonPayload<HandoffEventBatch>(text, passphrase);
							if (!batch || !Array.isArray(batch.events)) {
								errors.push(`对端事件批次格式无效 (${peerId} seq ${batchSeq})`);
								break;
							}

							let batchHighestSeq = currentCursor;
							for (const ev of batch.events) {
								if (ev.seq <= currentCursor) continue;
								const resApply = qdvlStore.applyRemoteHandoffEvent({
									eventId: ev.eventId,
									kind: ev.kind,
									payload: ev.payload,
									deviceId: peerId,
									deviceLabel: peerLabel,
								});
								if (resApply.applied) {
									pulledEvents++;
								}
								if (resApply.conflict) {
									const courseId = typeof ev.payload.courseId === "string" ? ev.payload.courseId : "";
									if (courseId) conflictCourses.add(courseId);
								}
								if (ev.seq > batchHighestSeq) {
									batchHighestSeq = ev.seq;
								}
							}

							const nextCursor = Math.max(batchHighestSeq, batchSeq);
							// Advance peer cursor ONLY after SQLite events in this batch committed cleanly.
							qdvlStore.setPeerCursor(peerId, nextCursor, peerLabel);
							currentCursor = nextCursor;
						} catch (err) {
							errors.push(`处理对端事件批次异常 (${peerId} seq ${batchSeq}): ${safeErrorMessage(err)}`);
							break;
						}
					}
				}

				// 2c. Reconcile reading positions from peer manifest (honors latest updatedAt, NOT max page)
				const localReadingBySha = new Map(
					qdvlStore.listReadingPositions().map((p) => [p.docSha256.toLowerCase(), p]),
				);
				for (const peerPos of peerManifest.readingPositions ?? []) {
					if (!peerPos?.docSha256 || !peerPos.updatedAt) continue;
					const key = peerPos.docSha256.toLowerCase();
					const localPos = localReadingBySha.get(key);
					if (!localPos || peerPos.updatedAt > localPos.updatedAt) {
						const saved = qdvlStore.saveReadingPosition(
							{
								...peerPos,
								deviceId: peerPos.deviceId || peerId,
								deviceLabel: peerPos.deviceLabel || peerLabel,
							},
							{ fromRemote: true },
						);
						localReadingBySha.set(key, saved);
					}
				}

				// 2d. Build handoff suggestions for QDVL checkpoints
				for (const cp of peerManifest.qdvlCheckpoints ?? []) {
					if (!cp.courseId) continue;
					const localWs = qdvlStore.listWorkspaces(cp.courseId)[0];
					const localCp = localWs ? qdvlStore.getCheckpoint(localWs.id) : null;
					const localQuestions = localWs ? qdvlStore.listQuestions(localWs.id) : [];
					const localQ = localCp?.currentQuestionId
						? localQuestions.find((q) => q.id === localCp.currentQuestionId) ?? null
						: null;

					const cameFromPeer = localCp?.deviceId === peerId;
					const peerIsNewer = !localCp || cp.updatedAt > localCp.updatedAt;
					const divergedOffline =
						conflictCourses.has(cp.courseId) ||
						Boolean(
							localCp &&
								localCp.deviceId &&
								localCp.deviceId !== peerId &&
								cp.questionFingerprint &&
								localQ?.fingerprint &&
								cp.questionFingerprint !== localQ.fingerprint &&
								cp.updatedAt <= localCp.updatedAt,
						);

					if (cameFromPeer || peerIsNewer || divergedOffline) {
						const qParam = cp.originalNo ? `&q=${encodeURIComponent(cp.originalNo)}` : "";
						suggestions.push({
							id: `qdvl:${peerId}:${cp.courseId}`,
							kind: "qdvl",
							deviceId: peerId,
							deviceLabel: peerLabel,
							courseId: cp.courseId,
							title: cp.title || cp.courseId,
							detail: buildStepDetail(cp),
							url: `/library?courseId=${encodeURIComponent(cp.courseId)}&tab=qdvl${qParam}`,
							updatedAt: cp.updatedAt,
							...(divergedOffline ? { conflict: true } : {}),
						});
					}
				}

				// 2e. Build handoff suggestions for reading positions
				for (const rp of peerManifest.readingPositions ?? []) {
					if (!rp?.docSha256) continue;
					const localPos = localReadingBySha.get(rp.docSha256.toLowerCase());
					const cameFromPeer = localPos?.deviceId === peerId;
					const peerIsNewer = !localPos || rp.updatedAt >= localPos.updatedAt;
					if (cameFromPeer || peerIsNewer) {
						const courseParam = rp.courseId ? `courseId=${encodeURIComponent(rp.courseId)}&` : "";
						const anchorSnippet = rp.anchorText?.trim() ? ` · ${rp.anchorText.trim().slice(0, 24)}` : "";
						suggestions.push({
							id: `reading:${peerId}:${rp.docSha256}`,
							kind: "reading",
							deviceId: peerId,
							deviceLabel: rp.deviceLabel || peerLabel,
							courseId: rp.courseId ?? "",
							title: rp.docTitle,
							detail: `第 ${rp.pageNo} 页${anchorSnippet}`,
							url: `/library?${courseParam}docSha256=${encodeURIComponent(rp.docSha256)}&page=${rp.pageNo}`,
							updatedAt: rp.updatedAt,
						});
					}
				}
			}
		}

		suggestions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		statusCache.set(deviceId, { suggestions, lastCheckedAt });
	}

	const cached = statusCache.get(deviceId);
	return {
		ok: errors.length === 0,
		deviceId,
		deviceLabel,
		pushedEvents,
		pulledEvents,
		uploadedBanks,
		downloadedBanks,
		pendingOutboxCount: qdvlStore.countPendingOutboxEvents(),
		suggestions: shouldPull ? suggestions : (cached?.suggestions ?? []),
		lastCheckedAt,
		errors,
	};
}

