import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../../config.ts";
import { emit } from "../../core/events.ts";
import { CURRENT_CHAT_VERSION, type ChatRecord } from "../../core/contracts.ts";
import type { QdvlExportBundle } from "../../core/qdvl/types.ts";
import { writeFileAtomicSync } from "../../store/atomic-write.ts";
import { readChatTombstones, writeChatTombstones } from "../../store/chats.ts";
import type { QdvlStore } from "../../store/qdvl.ts";
import { isTurnRunning } from "../turn-liveness.ts";

// ─── Learning Paths ───────────────────────────────────────────────────────────

export interface LearningPathSyncSummary {
	id: string;
	title: string;
	updatedAt: string;
	sha256: string;
}

export interface LearningPathSyncBundle {
	pathId: string;
	pathJson: Record<string, unknown>;
	sources: Record<string, string>;
	updatedAt: string;
	sha256: string;
}

interface LearningPathSyncLedger {
	knownIds: Record<string, string>;
	tombstones: Record<string, string>;
}

function lpDataDir(dataDir = PATHS.data): string {
	return path.join(dataDir, "plugins", "learning-path", "data");
}

function lpLedgerPath(dataDir = PATHS.data): string {
	return path.join(dataDir, "learning-path-sync-ledger.json");
}

function readLpLedger(dataDir = PATHS.data): LearningPathSyncLedger {
	const file = lpLedgerPath(dataDir);
	try {
		if (!fs.existsSync(file)) return { knownIds: {}, tombstones: {} };
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LearningPathSyncLedger>;
		return {
			knownIds: raw.knownIds && typeof raw.knownIds === "object" ? raw.knownIds : {},
			tombstones: raw.tombstones && typeof raw.tombstones === "object" ? raw.tombstones : {},
		};
	} catch {
		return { knownIds: {}, tombstones: {} };
	}
}

function writeLpLedger(ledger: LearningPathSyncLedger, dataDir = PATHS.data): void {
	const file = lpLedgerPath(dataDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, `${JSON.stringify(ledger, null, "\t")}\n`, { allowInPlaceFallback: true });
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function scanLearningPathsForSync(dataDir = PATHS.data): {
	paths: LearningPathSyncSummary[];
	tombstones: Record<string, string>;
} {
	const pathsDir = path.join(lpDataDir(dataDir), "paths");
	const ledger = readLpLedger(dataDir);
	const currentIds = new Set<string>();
	const paths: LearningPathSyncSummary[] = [];

	if (fs.existsSync(pathsDir)) {
		for (const entry of fs.readdirSync(pathsDir)) {
			if (!entry.endsWith(".json")) continue;
			const id = entry.slice(0, -5);
			if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
			try {
				const rawText = fs.readFileSync(path.join(pathsDir, entry), "utf8");
				const parsed = JSON.parse(rawText) as Record<string, unknown>;
				const updatedAt =
					typeof parsed.updatedAt === "string" && parsed.updatedAt
						? parsed.updatedAt
						: new Date(fs.statSync(path.join(pathsDir, entry)).mtimeMs).toISOString();
				const title = typeof parsed.title === "string" ? parsed.title : id;
				currentIds.add(id);
				ledger.knownIds[id] = updatedAt;
				delete ledger.tombstones[id];
				paths.push({
					id,
					title,
					updatedAt,
					sha256: sha256Text(rawText),
				});
			} catch {
				// ignore malformed file
			}
		}
	}

	const now = new Date().toISOString();
	let ledgerDirty = false;
	for (const knownId of Object.keys(ledger.knownIds)) {
		if (!currentIds.has(knownId)) {
			delete ledger.knownIds[knownId];
			ledger.tombstones[knownId] = now;
			ledgerDirty = true;
		}
	}
	if (ledgerDirty || currentIds.size > 0) {
		writeLpLedger(ledger, dataDir);
	}

	return { paths, tombstones: ledger.tombstones };
}

export function exportLearningPathBundle(
	pathId: string,
	dataDir = PATHS.data,
): LearningPathSyncBundle | null {
	if (!/^[A-Za-z0-9_-]+$/.test(pathId)) return null;
	const base = lpDataDir(dataDir);
	const pathFile = path.join(base, "paths", `${pathId}.json`);
	if (!fs.existsSync(pathFile)) return null;
	const rawText = fs.readFileSync(pathFile, "utf8");
	const pathJson = JSON.parse(rawText) as Record<string, unknown>;
	const sourcesDir = path.join(base, "sources");
	const sources: Record<string, string> = {};

	const sourceIds = new Set<string>();
	if (Array.isArray(pathJson.sources)) {
		for (const s of pathJson.sources) {
			if (typeof s === "string") sourceIds.add(s);
			else if (s && typeof s === "object" && typeof (s as Record<string, unknown>).id === "string") {
				sourceIds.add(String((s as Record<string, unknown>).id));
			}
		}
	}
	if (Array.isArray(pathJson.nodes)) {
		for (const n of pathJson.nodes) {
			if (n && typeof n === "object" && typeof (n as Record<string, unknown>).sourceId === "string") {
				sourceIds.add(String((n as Record<string, unknown>).sourceId));
			}
		}
	}
	for (const sid of sourceIds) {
		if (!/^[A-Za-z0-9_-]+$/.test(sid)) continue;
		const srcFile = path.join(sourcesDir, `${sid}.md`);
		if (fs.existsSync(srcFile)) {
			sources[sid] = fs.readFileSync(srcFile, "utf8");
		}
	}

	const updatedAt =
		typeof pathJson.updatedAt === "string" && pathJson.updatedAt
			? pathJson.updatedAt
			: new Date().toISOString();

	return {
		pathId,
		pathJson,
		sources,
		updatedAt,
		sha256: sha256Text(rawText),
	};
}

export function applyIncomingLearningPathBundle(
	bundle: LearningPathSyncBundle,
	dataDir = PATHS.data,
): { applied: boolean; pathId: string } {
	if (!bundle || !/^[A-Za-z0-9_-]+$/.test(bundle.pathId)) {
		throw new Error("Invalid learning path bundle");
	}
	const base = lpDataDir(dataDir);
	const pathsDir = path.join(base, "paths");
	const sourcesDir = path.join(base, "sources");
	fs.mkdirSync(pathsDir, { recursive: true });
	fs.mkdirSync(sourcesDir, { recursive: true });

	const pathFile = path.join(pathsDir, `${bundle.pathId}.json`);
	if (fs.existsSync(pathFile)) {
		try {
			const existing = JSON.parse(fs.readFileSync(pathFile, "utf8")) as Record<string, unknown>;
			const existingUpdated = typeof existing.updatedAt === "string" ? existing.updatedAt : "";
			if (existingUpdated && existingUpdated >= bundle.updatedAt) {
				return { applied: false, pathId: bundle.pathId };
			}
		} catch {
			// overwrite malformed local
		}
	}

	writeFileAtomicSync(pathFile, `${JSON.stringify(bundle.pathJson, null, "\t")}\n`, {
		allowInPlaceFallback: true,
	});
	for (const [sid, content] of Object.entries(bundle.sources ?? {})) {
		if (!/^[A-Za-z0-9_-]+$/.test(sid) || typeof content !== "string") continue;
		writeFileAtomicSync(path.join(sourcesDir, `${sid}.md`), content, { allowInPlaceFallback: true });
	}

	const ledger = readLpLedger(dataDir);
	ledger.knownIds[bundle.pathId] = bundle.updatedAt;
	delete ledger.tombstones[bundle.pathId];
	writeLpLedger(ledger, dataDir);

	emit("plugin-message", { pluginId: "learning-path", topic: "paths-changed" });
	return { applied: true, pathId: bundle.pathId };
}

export function applyIncomingLearningPathTombstones(
	tombstones: Record<string, string>,
	dataDir = PATHS.data,
): { deletedIds: string[] } {
	const pathsDir = path.join(lpDataDir(dataDir), "paths");
	const ledger = readLpLedger(dataDir);
	const deletedIds: string[] = [];

	for (const [id, deletedAt] of Object.entries(tombstones)) {
		if (!/^[A-Za-z0-9_-]+$/.test(id) || typeof deletedAt !== "string") continue;
		const pathFile = path.join(pathsDir, `${id}.json`);
		let shouldDelete = true;
		if (fs.existsSync(pathFile)) {
			try {
				const existing = JSON.parse(fs.readFileSync(pathFile, "utf8")) as Record<string, unknown>;
				const existingUpdated = typeof existing.updatedAt === "string" ? existing.updatedAt : "";
				if (existingUpdated && existingUpdated > deletedAt) {
					shouldDelete = false;
				}
			} catch {
				// delete malformed
			}
			if (shouldDelete) {
				fs.unlinkSync(pathFile);
				deletedIds.push(id);
			}
		}
		if (shouldDelete) {
			delete ledger.knownIds[id];
			ledger.tombstones[id] = deletedAt;
		}
	}

	if (deletedIds.length > 0) {
		writeLpLedger(ledger, dataDir);
		emit("plugin-message", { pluginId: "learning-path", topic: "paths-changed" });
	}
	return { deletedIds };
}

// ─── AI Chats ─────────────────────────────────────────────────────────────────

export interface ChatSyncSummary {
	id: string;
	title: string;
	updatedAt: string;
	messageCount: number;
	sha256: string;
}

function chatsDirPath(dataDir = PATHS.data): string {
	return dataDir === PATHS.data ? PATHS.chats : path.join(dataDir, "chats");
}

function chatFilePath(id: string, dataDir = PATHS.data): string {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid chat id: ${id}`);
	return path.join(chatsDirPath(dataDir), `${id}.json`);
}

export function scanChatsForSync(dataDir = PATHS.data): {
	chats: ChatSyncSummary[];
	tombstones: Record<string, string>;
} {
	const dir = chatsDirPath(dataDir);
	const chats: ChatSyncSummary[] = [];
	if (fs.existsSync(dir)) {
		for (const entry of fs.readdirSync(dir)) {
			if (!entry.endsWith(".json")) continue;
			const id = entry.slice(0, -5);
			if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
			try {
				const rawText = fs.readFileSync(path.join(dir, entry), "utf8");
				const parsed = JSON.parse(rawText) as ChatRecord;
				chats.push({
					id: parsed.id || id,
					title: parsed.title || "Untitled session",
					updatedAt: parsed.updatedAt || "",
					messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
					sha256: sha256Text(rawText),
				});
			} catch {
				// ignore malformed
			}
		}
	}
	return { chats, tombstones: readChatTombstones(dataDir) };
}

export function readChatForSync(chatId: string, dataDir = PATHS.data): ChatRecord | null {
	try {
		const file = chatFilePath(chatId, dataDir);
		if (!fs.existsSync(file)) return null;
		return JSON.parse(fs.readFileSync(file, "utf8")) as ChatRecord;
	} catch {
		return null;
	}
}

function isLinearContinuation(a: ChatRecord, b: ChatRecord): boolean {
	const aMsgs = a.messages ?? [];
	const bMsgs = b.messages ?? [];
	const minLen = Math.min(aMsgs.length, bMsgs.length);
	for (let i = 0; i < minLen; i++) {
		if (JSON.stringify(aMsgs[i]) !== JSON.stringify(bMsgs[i])) {
			return false;
		}
	}
	return true;
}

export function applyIncomingChatRecord(
	incoming: ChatRecord,
	opts?: { peerName?: string; dataDir?: string },
): { status: "created" | "merged" | "forked" | "skipped_running" | "unchanged"; chatId: string; forkId?: string } {
	const dataDir = opts?.dataDir ?? PATHS.data;
	if (!/^[A-Za-z0-9_-]+$/.test(incoming.id)) {
		throw new Error(`Invalid chat id: ${incoming.id}`);
	}
	if (isTurnRunning(incoming.id)) {
		return { status: "skipped_running", chatId: incoming.id };
	}

	const dir = chatsDirPath(dataDir);
	fs.mkdirSync(dir, { recursive: true });
	const existing = readChatForSync(incoming.id, dataDir);

	if (!existing) {
		writeFileAtomicSync(
			chatFilePath(incoming.id, dataDir),
			JSON.stringify({ ...incoming, version: CURRENT_CHAT_VERSION }, null, "\t"),
			{ allowInPlaceFallback: true },
		);
		const tombstones = readChatTombstones(dataDir);
		if (incoming.id in tombstones) {
			delete tombstones[incoming.id];
			writeChatTombstones(tombstones, dataDir);
		}
		emit("chats-changed", {});
		return { status: "created", chatId: incoming.id };
	}

	if (
		existing.updatedAt === incoming.updatedAt &&
		(existing.messages?.length ?? 0) === (incoming.messages?.length ?? 0)
	) {
		return { status: "unchanged", chatId: incoming.id };
	}

	if (isLinearContinuation(existing, incoming)) {
		const useIncomingMsgs =
			(incoming.messages?.length ?? 0) > (existing.messages?.length ?? 0) ||
			((incoming.messages?.length ?? 0) === (existing.messages?.length ?? 0) &&
				incoming.updatedAt > existing.updatedAt);
		const primary = useIncomingMsgs ? incoming : existing;
		const secondary = useIncomingMsgs ? existing : incoming;
		const merged: ChatRecord = {
			...primary,
			version: CURRENT_CHAT_VERSION,
			imageSnapshots: { ...(secondary.imageSnapshots ?? {}), ...(primary.imageSnapshots ?? {}) },
			turns: (primary.turns?.length ?? 0) >= (secondary.turns?.length ?? 0) ? primary.turns : secondary.turns,
			extractions:
				(primary.extractions?.length ?? 0) >= (secondary.extractions?.length ?? 0)
					? primary.extractions
					: secondary.extractions,
		};
		writeFileAtomicSync(chatFilePath(incoming.id, dataDir), JSON.stringify(merged, null, "\t"), {
			allowInPlaceFallback: true,
		});
		emit("chats-changed", {});
		return { status: "merged", chatId: incoming.id };
	}

	// Offline fork: keep newer as primary, save diverged branch as chat_fork_<hash>
	const incomingIsNewer = incoming.updatedAt > existing.updatedAt;
	const primary = incomingIsNewer ? incoming : existing;
	const diverged = incomingIsNewer ? existing : incoming;
	const forkHash = createHash("sha256")
		.update(`${diverged.id}:${diverged.updatedAt}:${diverged.messages?.length ?? 0}`)
		.digest("hex")
		.slice(0, 10);
	const forkId = `chat_fork_${forkHash}`;
	const peerLabel = incomingIsNewer ? "本机" : opts?.peerName?.trim() || "对端";
	const forkRecord: ChatRecord = {
		...diverged,
		id: forkId,
		title: `${diverged.title || "Untitled session"} (来自${peerLabel}离线副本)`,
		version: CURRENT_CHAT_VERSION,
	};

	writeFileAtomicSync(
		chatFilePath(incoming.id, dataDir),
		JSON.stringify({ ...primary, version: CURRENT_CHAT_VERSION }, null, "\t"),
		{ allowInPlaceFallback: true },
	);
	writeFileAtomicSync(chatFilePath(forkId, dataDir), JSON.stringify(forkRecord, null, "\t"), {
		allowInPlaceFallback: true,
	});
	emit("chats-changed", {});
	return { status: "forked", chatId: incoming.id, forkId };
}

export function applyIncomingChatTombstones(
	tombstones: Record<string, string>,
	dataDir = PATHS.data,
): { deletedIds: string[] } {
	const localTombstones = readChatTombstones(dataDir);
	const deletedIds: string[] = [];
	for (const [id, deletedAt] of Object.entries(tombstones)) {
		if (!/^[A-Za-z0-9_-]+$/.test(id) || typeof deletedAt !== "string") continue;
		if (isTurnRunning(id)) continue;
		const existing = readChatForSync(id, dataDir);
		if (existing && existing.updatedAt > deletedAt) continue;
		if (existing) {
			try {
				fs.unlinkSync(chatFilePath(id, dataDir));
				deletedIds.push(id);
			} catch {
				// ignore
			}
		}
		localTombstones[id] = deletedAt;
	}
	if (deletedIds.length > 0) {
		writeChatTombstones(localTombstones, dataDir);
		emit("chats-changed", {});
	}
	return { deletedIds };
}

// ─── QDVL Workspaces ──────────────────────────────────────────────────────────

export interface QdvlWorkspaceSyncSummary {
	workspaceId: string;
	courseId: string;
	courseSyncId: string;
	title: string;
	updatedAt: string;
}

export function summarizeQdvlWorkspacesForSync(qdvlStore: QdvlStore): QdvlWorkspaceSyncSummary[] {
	const out: QdvlWorkspaceSyncSummary[] = [];
	for (const ws of qdvlStore.listWorkspaces()) {
		out.push({
			workspaceId: ws.id,
			courseId: ws.courseId,
			courseSyncId: ws.courseId,
			title: ws.title,
			updatedAt: ws.updatedAt,
		});
	}
	return out;
}

export function exportQdvlWorkspaceForSync(
	qdvlStore: QdvlStore,
	workspaceId: string,
	courseId: string,
): (QdvlExportBundle & { courseSyncId?: string; courseTitle?: string }) | null {
	try {
		const bundle = qdvlStore.exportBundle(workspaceId, courseId);
		return {
			...bundle,
			courseSyncId: courseId,
		};
	} catch {
		return null;
	}
}

export function applyIncomingQdvlWorkspaceBundle(
	qdvlStore: QdvlStore,
	bundle: QdvlExportBundle & { courseSyncId?: string; courseTitle?: string },
) {
	const targetCourseId = bundle.courseSyncId || bundle.courseId || "default";
	const targetWorkspace = qdvlStore.getOrCreateWorkspace(targetCourseId, null, bundle.courseTitle);
	return qdvlStore.importBundle(targetWorkspace.id, bundle);
}
