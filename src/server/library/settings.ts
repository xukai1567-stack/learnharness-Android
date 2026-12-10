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
	BUILTIN_PARSER_PROVIDERS,
	DEFAULT_LIBRARY_PARSER_SETTINGS,
	normalizeParserBaseUrl,
	type BuiltinParserProviderId,
	type LibraryParserSettings,
	type MinerUCustomProtocol,
	type MinerUModelVersion,
} from "../../core/library/index.ts";

const SETTINGS_FILENAME = "parser-settings.json";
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

	return {
		defaultProvider,
		modelVersion,
		isOcr: typeof rec.isOcr === "boolean" ? rec.isOcr : DEFAULT_LIBRARY_PARSER_SETTINGS.isOcr,
		enableFormula: typeof rec.enableFormula === "boolean" ? rec.enableFormula : DEFAULT_LIBRARY_PARSER_SETTINGS.enableFormula,
		enableTable: typeof rec.enableTable === "boolean" ? rec.enableTable : DEFAULT_LIBRARY_PARSER_SETTINGS.enableTable,
		language,
		customBaseUrl,
		customProtocol,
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
