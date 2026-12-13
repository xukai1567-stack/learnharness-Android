/**
 * Non-secret Document Parser settings stored inside `<LIBRARY_DIR>/parser-settings.json`.
 * Secrets (MinerU API Token & custom server token) NEVER live here — they live in
 * protected `auth.json` (0600) via `src/store/auth.ts`.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { LIBRARY_DIR } from "../../../config.ts";
import {
	clampSplitConcurrency,
	clampSplitMaxPages,
	BUILTIN_PARSER_PROVIDERS,
	DEFAULT_LIBRARY_PARSER_SETTINGS,
	normalizeParserBaseUrl,
	type BuiltinParserProviderId,
	type LibraryParserSettings,
	type MinerUCustomProtocol,
	type MinerUModelVersion,
	type MinerUTokenEntrySummary,
	type MinerUTokenStatusState,
} from "../../core/library/index.ts";
import {
	createMineruTokenId,
	readMineruAuth,
	writeMineruAuth,
	type MineruAuth,
	type MineruTokenEntry,
} from "../../store/auth.ts";

export {
	createMineruTokenId,
	readMineruAuth,
	writeMineruAuth,
	type MineruAuth,
	type MineruTokenEntry,
};

const SETTINGS_FILENAME = "parser-settings.json";
const TOKEN_STATES_FILENAME = "mineru-token-states.json";
const MODEL_VERSIONS = new Set<MinerUModelVersion>(["pipeline", "vlm", "MinerU-HTML"]);
const PROTOCOLS = new Set<MinerUCustomProtocol>(["v4-compat", "mineru-api"]);

export function sanitizeLibraryParserSettings(raw: unknown): LibraryParserSettings {
	const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const defaultProvider = typeof rec.defaultProvider === "string"
		&& (BUILTIN_PARSER_PROVIDERS as readonly string[]).includes(rec.defaultProvider)
		? (rec.defaultProvider as BuiltinParserProviderId)
		: DEFAULT_LIBRARY_PARSER_SETTINGS.defaultProvider;

	const modelVersion = typeof rec.modelVersion === "string" && MODEL_VERSIONS.has(rec.modelVersion as MinerUModelVersion)
		? (rec.modelVersion as MinerUModelVersion)
		: DEFAULT_LIBRARY_PARSER_SETTINGS.modelVersion;

	const customProtocol = typeof rec.customProtocol === "string" && PROTOCOLS.has(rec.customProtocol as MinerUCustomProtocol)
		? (rec.customProtocol as MinerUCustomProtocol)
		: DEFAULT_LIBRARY_PARSER_SETTINGS.customProtocol;

	let customBaseUrl = "";
	if (typeof rec.customBaseUrl === "string" && rec.customBaseUrl.trim()) {
		try {
			customBaseUrl = normalizeParserBaseUrl(rec.customBaseUrl);
		} catch {
			customBaseUrl = "";
		}
	}

	const language = typeof rec.language === "string" && /^[a-zA-Z_-]{1,20}$/.test(rec.language.trim())
		? rec.language.trim()
		: DEFAULT_LIBRARY_PARSER_SETTINGS.language;

	const splitMaxPages = clampSplitMaxPages(typeof rec.splitMaxPages === "number" ? rec.splitMaxPages : DEFAULT_LIBRARY_PARSER_SETTINGS.splitMaxPages);
	const splitConcurrency = clampSplitConcurrency(typeof rec.splitConcurrency === "number" ? rec.splitConcurrency : DEFAULT_LIBRARY_PARSER_SETTINGS.splitConcurrency);

	return {
		defaultProvider,
		modelVersion,
		isOcr: typeof rec.isOcr === "boolean" ? rec.isOcr : DEFAULT_LIBRARY_PARSER_SETTINGS.isOcr,
		enableFormula: typeof rec.enableFormula === "boolean" ? rec.enableFormula : DEFAULT_LIBRARY_PARSER_SETTINGS.enableFormula,
		enableTable: typeof rec.enableTable === "boolean" ? rec.enableTable : DEFAULT_LIBRARY_PARSER_SETTINGS.enableTable,
		language,
		customBaseUrl,
		customProtocol,
		splitMaxPages,
		splitConcurrency,
	};
}

export function readLibraryParserSettings(rootDir = LIBRARY_DIR): LibraryParserSettings {
	const file = path.join(rootDir, SETTINGS_FILENAME);
	try {
		if (!fs.existsSync(file)) return { ...DEFAULT_LIBRARY_PARSER_SETTINGS };
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return sanitizeLibraryParserSettings(parsed);
	} catch {
		return { ...DEFAULT_LIBRARY_PARSER_SETTINGS };
	}
}

export async function writeLibraryParserSettings(
	patch: Partial<LibraryParserSettings>,
	rootDir = LIBRARY_DIR,
): Promise<LibraryParserSettings> {
	const current = readLibraryParserSettings(rootDir);
	// Validate customBaseUrl strictly if caller explicitly provided a non-empty string.
	if (patch.customBaseUrl !== undefined && patch.customBaseUrl.trim()) {
		normalizeParserBaseUrl(patch.customBaseUrl);
	}
	const next = sanitizeLibraryParserSettings({ ...current, ...patch });
	await fsp.mkdir(rootDir, { recursive: true });
	const file = path.join(rootDir, SETTINGS_FILENAME);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
	await fsp.rename(tmp, file);
	return next;
}

export function maskSecretToken(token: string | undefined): string {
	if (!token) return "";
	if (token.length <= 8) return "••••••••";
	return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

// ─── Non-secret MinerU Token Pool Status (resets daily at 00:00 Beijing Time) ─

export interface MineruTokenStateRecord {
	status: MinerUTokenStatusState;
	exhaustedDay?: string;
	lastError?: string;
	updatedAt: string;
}

/** Return YYYY-MM-DD in Asia/Shanghai (UTC+8, no DST). */
export function getBeijingDateString(now = new Date()): string {
	return new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function readRawTokenStates(rootDir = LIBRARY_DIR): Record<string, MineruTokenStateRecord> {
	const file = path.join(rootDir, TOKEN_STATES_FILENAME);
	try {
		if (!fs.existsSync(file)) return {};
		const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Record<string, MineruTokenStateRecord> = {};
		for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
			if (!val || typeof val !== "object" || Array.isArray(val)) continue;
			const rec = val as Record<string, unknown>;
			if (rec.status !== "active" && rec.status !== "exhausted" && rec.status !== "invalid") continue;
			out[id] = {
				status: rec.status,
				...(typeof rec.exhaustedDay === "string" ? { exhaustedDay: rec.exhaustedDay } : {}),
				...(typeof rec.lastError === "string" ? { lastError: rec.lastError.slice(0, 300) } : {}),
				updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
			};
		}
		return out;
	} catch {
		return {};
	}
}

function writeRawTokenStates(states: Record<string, MineruTokenStateRecord>, rootDir = LIBRARY_DIR): void {
	fs.mkdirSync(rootDir, { recursive: true });
	const file = path.join(rootDir, TOKEN_STATES_FILENAME);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, JSON.stringify(states, null, 2) + "\n", "utf8");
	fs.renameSync(tmp, file);
}

/** Read effective token statuses for `now`, automatically clearing prior-day `exhausted` states. */
export function readMineruTokenStates(
	rootDir = LIBRARY_DIR,
	now = new Date(),
): Record<string, MineruTokenStateRecord> {
	const today = getBeijingDateString(now);
	const raw = readRawTokenStates(rootDir);
	const activeMap: Record<string, MineruTokenStateRecord> = {};
	for (const [id, state] of Object.entries(raw)) {
		if (state.status === "exhausted" && state.exhaustedDay !== today) {
			continue; // Midnight UTC+8 passed — automatically recovered!
		}
		if (state.status === "active") continue;
		activeMap[id] = state;
	}
	return activeMap;
}

export function markMineruTokenState(
	tokenId: string,
	update: { status: "exhausted" | "invalid"; lastError?: string },
	rootDir = LIBRARY_DIR,
	now = new Date(),
): void {
	const current = readMineruTokenStates(rootDir, now);
	const today = getBeijingDateString(now);
	current[tokenId] = {
		status: update.status,
		...(update.status === "exhausted" ? { exhaustedDay: today } : {}),
		...(update.lastError ? { lastError: update.lastError.slice(0, 300) } : {}),
		updatedAt: now.toISOString(),
	};
	writeRawTokenStates(current, rootDir);
}

export function resetMineruTokenState(tokenId?: string, rootDir = LIBRARY_DIR): void {
	if (!tokenId) {
		writeRawTokenStates({}, rootDir);
		return;
	}
	const current = readRawTokenStates(rootDir);
	if (Object.hasOwn(current, tokenId)) {
		delete current[tokenId];
		writeRawTokenStates(current, rootDir);
	}
}

export function pruneMineruTokenStates(validTokenIds: readonly string[], rootDir = LIBRARY_DIR): void {
	const validSet = new Set(validTokenIds);
	const current = readRawTokenStates(rootDir);
	let changed = false;
	for (const id of Object.keys(current)) {
		if (!validSet.has(id)) {
			delete current[id];
			changed = true;
		}
	}
	if (changed) writeRawTokenStates(current, rootDir);
}

export function buildMineruTokenSummaries(
	tokens: readonly MineruTokenEntry[],
	rootDir = LIBRARY_DIR,
	now = new Date(),
): MinerUTokenEntrySummary[] {
	const states = readMineruTokenStates(rootDir, now);
	return tokens.map((entry, idx) => {
		const st = states[entry.id];
		return {
			id: entry.id,
			label: entry.label || `Token #${idx + 1}`,
			mask: maskSecretToken(entry.token),
			status: st?.status ?? "active",
			exhaustedDay: st?.exhaustedDay ?? null,
			lastError: st?.lastError ?? null,
			updatedAt: st?.updatedAt ?? null,
		};
	});
}
