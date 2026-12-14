import fs from "node:fs";
import path from "node:path";
import { LIBRARY_DIR } from "../../../config.ts";
import type { QdvlStore } from "../../store/qdvl.ts";

export type SyncMode = "off" | "lan_only";

export interface SyncModeState {
	mode: SyncMode;
	updatedAt: string;
}

export interface WebdavSwitchPreview {
	currentMode: SyncMode;
	targetMode: "webdav";
	pendingOutboxCount: number;
	readingPositionCount: number;
	privateLanRecordsNote: string;
}

export class WebdavBlockedError extends Error {
	readonly code = "WEBDAV_BLOCKED_BY_SYNC_MODE";
	readonly statusCode = 409;
	readonly mode: SyncMode;

	constructor(mode: SyncMode, operation = "WebDAV request") {
		super(`${operation} is blocked while syncMode is "${mode}"`);
		this.name = "WebdavBlockedError";
		this.mode = mode;
	}
}

const SYNC_MODE_FILENAME = "sync-mode.json";
const WEBDAV_SETTINGS_FILENAME = "webdav-settings.json";

function isValidSyncMode(value: unknown): value is SyncMode {
	return value === "off" || value === "lan_only";
}

export function getSyncMode(rootDir = LIBRARY_DIR): SyncMode {
	const file = path.join(rootDir, SYNC_MODE_FILENAME);
	try {
		if (fs.existsSync(file)) {
			const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
			if (isValidSyncMode(raw.mode)) {
				return raw.mode;
			}
			if (raw.mode === "webdav") {
				return "lan_only";
			}
		}
	} catch {
		// Fall through
	}
	return "off";
}

export function setSyncMode(mode: SyncMode, rootDir = LIBRARY_DIR): SyncMode {
	if (!isValidSyncMode(mode)) {
		throw new Error(`Invalid sync mode: ${String(mode)}`);
	}
	fs.mkdirSync(rootDir, { recursive: true });
	const file = path.join(rootDir, SYNC_MODE_FILENAME);
	const state: SyncModeState = {
		mode,
		updatedAt: new Date().toISOString(),
	};
	fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
	return mode;
}

export function assertWebdavAllowed(rootDir = LIBRARY_DIR, operation = "WebDAV request"): void {
	const mode = getSyncMode(rootDir);
	throw new WebdavBlockedError(mode, operation);
}

export function getWebdavSwitchPreview(opts?: {
	rootDir?: string;
	qdvlStore?: Pick<QdvlStore, "countPendingOutboxEvents" | "listReadingPositions">;
}): WebdavSwitchPreview {
	const rootDir = opts?.rootDir ?? LIBRARY_DIR;
	const currentMode = getSyncMode(rootDir);
	const pendingOutboxCount = opts?.qdvlStore ? opts.qdvlStore.countPendingOutboxEvents() : 0;
	const readingPositionCount = opts?.qdvlStore ? opts.qdvlStore.listReadingPositions().length : 0;
	return {
		currentMode,
		targetMode: "webdav",
		pendingOutboxCount,
		readingPositionCount,
		privateLanRecordsNote:
			"Switching to webdav will not automatically upload private LAN-only records; only explicitly queued outbox items will sync.",
	};
}
