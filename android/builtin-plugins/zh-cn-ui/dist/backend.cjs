"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CONFIG_FILE = "config.json";
const CACHE_FILE = "model-cache.json";
const MAX_LOCALE_FILE_BYTES = 512 * 1024;
const MAX_BATCH_SIZE = 25;

const LOCALE_CANDIDATES = [
	["dist", "assets", "zh-CN.json"],
	["dist", "assets", "zh.json"],
	["dist", "assets", "i18n", "zh-CN.json"],
	["dist", "assets", "locales", "zh-CN.json"],
	["assets", "zh-CN.json"],
	["assets", "zh.json"],
	["assets", "i18n", "zh-CN.json"],
	["assets", "locales", "zh-CN.json"],
];

function writeAtomicJson(filePath, value) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
	fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) return fallback;
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

/**
 * Scan sibling plugin directories (read-only) for optional built-in Chinese locale JSONs.
 * Never follows symlinks and caps file sizes to 512 KiB.
 */
function collectPluginLocales(pluginsRootDir) {
	const merged = Object.create(null);
	if (!pluginsRootDir) return merged;
	let entries;
	try {
		entries = fs.readdirSync(pluginsRootDir, { withFileTypes: true });
	} catch {
		return merged;
	}

	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "zh-cn-ui") continue;
		const pluginDir = path.join(pluginsRootDir, entry.name);
		for (const relParts of LOCALE_CANDIDATES) {
			const candidate = path.join(pluginDir, ...relParts);
			try {
				const st = fs.lstatSync(candidate);
				if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LOCALE_FILE_BYTES) continue;
				const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				for (const [k, v] of Object.entries(parsed)) {
					if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim() && k.length <= 300 && v.length <= 300) {
						merged[k.trim()] = v.trim();
					}
				}
			} catch {
				// Ignore invalid or absent locale files cleanly.
			}
		}
	}
	return merged;
}

/**
 * Parse a JSON object from an LLM reply (stripping optional markdown code fences),
 * accepting only keys present in `requestedTexts` with non-empty string values <= 300 chars.
 */
function parseModelTranslationJson(rawText, requestedTexts) {
	const out = Object.create(null);
	if (typeof rawText !== "string" || !rawText.trim()) return out;
	const allowed = new Set(requestedTexts);
	let cleaned = rawText.trim();
	const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i.exec(cleaned);
	if (fenceMatch) cleaned = fenceMatch[1].trim();
	else {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
	}
	let parsed;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		return out;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
	for (const [k, v] of Object.entries(parsed)) {
		if (!allowed.has(k)) continue;
		if (typeof v !== "string") continue;
		const val = v.trim();
		if (!val || val.length > 300) continue;
		out[k] = val;
	}
	return out;
}

function extractAssistantText(message) {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function activate(ctx) {
	const dataDir = ctx.dataDirectory;
	const configFile = path.join(dataDir, CONFIG_FILE);
	const cacheFile = path.join(dataDir, CACHE_FILE);
	const pluginsRootDir = path.resolve(ctx.directory, "..", "..");

	const readConfig = () => {
		const raw = readJsonSafe(configFile, {});
		const model = raw.model && typeof raw.model === "object" && typeof raw.model.provider === "string" && typeof raw.model.id === "string"
			? { provider: raw.model.provider, id: raw.model.id }
			: null;
		return {
			modelTranslateEnabled: raw.modelTranslateEnabled === true,
			model,
		};
	};

	const readCache = () => {
		const raw = readJsonSafe(cacheFile, { version: 1, entries: {} });
		const entries = raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)
			? raw.entries
			: {};
		const clean = Object.create(null);
		for (const [k, rec] of Object.entries(entries)) {
			if (rec && typeof rec === "object" && typeof rec.zh === "string" && rec.zh.trim()) {
				clean[k] = {
					zh: rec.zh.trim(),
					model: typeof rec.model === "string" ? rec.model : "",
					updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
				};
			}
		}
		return clean;
	};

	const flatCache = (entries) => {
		const out = Object.create(null);
		for (const [k, rec] of Object.entries(entries)) out[k] = rec.zh;
		return out;
	};

	const resolveCatalog = async () => {
		try {
			const catalog = await ctx.inference.catalog();
			const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
			const hasKeyPresentFlag = providers.some((p) => p && typeof p.keyPresent === "boolean");
			const configuredProviders = hasKeyPresentFlag
				? new Set(providers.filter((p) => p && p.keyPresent === true && typeof p.id === "string").map((p) => p.id))
				: null;
			const list = Array.isArray(catalog?.models) ? catalog.models : [];
			const models = list
				.filter((m) => m && typeof m.provider === "string" && typeof m.id === "string" && (!configuredProviders || configuredProviders.has(m.provider)))
				.map((m) => ({
					provider: m.provider,
					id: m.id,
					name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : `${m.provider}/${m.id}`,
				}));
			const findInModels = (spec) => {
				if (!spec || typeof spec.provider !== "string" || typeof spec.id !== "string") return null;
				return models.find((m) => m.provider === spec.provider && m.id === spec.id) || null;
			};
			const defaultModel = findInModels(catalog?.slots?.cheap?.model)
				|| findInModels(catalog?.defaults?.model)
				|| findInModels(catalog?.slots?.strong?.model)
				|| models[0]
				|| null;
			return { models, defaultModel };
		} catch {
			return { models: [], defaultModel: null };
		}
	};

	ctx.handle("i18n.bootstrap", async () => {
		const config = readConfig();
		const entries = readCache();
		const pluginLocales = collectPluginLocales(pluginsRootDir);
		const { models, defaultModel } = await resolveCatalog();
		const cacheEntries = Object.entries(entries)
			.map(([key, rec]) => ({ key, zh: rec.zh, model: rec.model || "", updatedAt: rec.updatedAt || "" }))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return {
			config,
			cache: flatCache(entries),
			cacheEntries,
			totalCached: cacheEntries.length,
			pluginLocales,
			models,
			defaultModel,
		};
	});

	ctx.handle("i18n.setConfig", (input) => {
		const current = readConfig();
		const body = input && typeof input === "object" ? input : {};
		const next = {
			modelTranslateEnabled: typeof body.modelTranslateEnabled === "boolean"
				? body.modelTranslateEnabled
				: current.modelTranslateEnabled,
			model: body.model === null
				? null
				: body.model && typeof body.model === "object" && typeof body.model.provider === "string" && typeof body.model.id === "string"
					? { provider: body.model.provider.trim(), id: body.model.id.trim() }
					: current.model,
		};
		writeAtomicJson(configFile, next);
		return { config: next };
	});

	ctx.handle("i18n.translateBatch", async (input) => {
		const config = readConfig();
		const entries = readCache();
		const totalCached = Object.keys(entries).length;
		if (!config.modelTranslateEnabled) {
			return { translations: {}, skipped: true, totalCached };
		}

		const rawTexts = input && typeof input === "object" && Array.isArray(input.texts) ? input.texts : [];
		const batch = [];
		const seen = new Set();
		const fromCache = Object.create(null);

		for (const item of rawTexts) {
			if (typeof item !== "string") continue;
			const clean = item.replace(/\s+/g, " ").trim();
			if (clean.length < 2 || clean.length > 160) continue;
			if (Object.prototype.hasOwnProperty.call(entries, clean)) {
				fromCache[clean] = entries[clean].zh;
				continue;
			}
			if (seen.has(clean)) continue;
			seen.add(clean);
			batch.push(clean);
			if (batch.length >= MAX_BATCH_SIZE) break;
		}

		if (batch.length === 0) {
			return { translations: fromCache, added: 0, totalCached };
		}

		const { models, defaultModel } = await resolveCatalog();
		const chosen = config.model
			&& models.some((m) => m.provider === config.model.provider && m.id === config.model.id)
			? config.model
			: defaultModel
				? { provider: defaultModel.provider, id: defaultModel.id }
				: null;

		if (!chosen) {
			throw new Error("未找到可用的已配置模型，请先在「设置 → 模型 / API 密钥」中配置至少一个模型。");
		}

		const systemPrompt = [
			"You are a concise Simplified Chinese (简体中文) UI translator for an educational app (LearnHarness) and its plugins.",
			"Translate the given English UI labels, menu items, buttons, tooltips, and settings descriptions into natural, idiomatic Simplified Chinese.",
			"Keep product/proper nouns (e.g., LearnHarness, MinerU, PDF, Markdown, LaTeX, WebDAV, Learning Paths) or variables/placeholders intact.",
			"Return ONLY a valid JSON object mapping each original English string to its Simplified Chinese translation. No markdown fences or extra commentary.",
		].join("\n");

		const result = await ctx.inference.complete({
			model: chosen,
			purpose: "user",
			context: {
				systemPrompt,
				messages: [
					{
						role: "user",
						content: JSON.stringify(batch),
						timestamp: Date.now(),
					},
				],
			},
			options: { temperature: 0.1, maxTokens: 2048 },
			signal: ctx.signal,
		});

		if (result.stopReason === "error" || result.stopReason === "aborted") {
			throw new Error(result.errorMessage || "模型翻译请求失败");
		}

		const parsed = parseModelTranslationJson(extractAssistantText(result), batch);
		const now = new Date().toISOString();
		let added = 0;
		for (const [k, zh] of Object.entries(parsed)) {
			entries[k] = { zh, model: `${chosen.provider}/${chosen.id}`, updatedAt: now };
			fromCache[k] = zh;
			added++;
		}
		if (added > 0) {
			writeAtomicJson(cacheFile, { version: 1, entries });
		}

		return {
			translations: fromCache,
			added,
			totalCached: Object.keys(entries).length,
		};
	});

	ctx.handle("i18n.clearCache", () => {
		writeAtomicJson(cacheFile, { version: 1, entries: {} });
		return { ok: true, totalCached: 0 };
	});

	ctx.handle("i18n.updateCacheEntry", (input) => {
		const body = input && typeof input === "object" ? input : {};
		const key = typeof body.key === "string" ? body.key.trim() : "";
		const zh = typeof body.zh === "string" ? body.zh.trim() : "";
		if (!key || !zh || zh.length > 300) {
			throw new Error("译文不能为空且长度不能超过 300 个字符");
		}
		const entries = readCache();
		const now = new Date().toISOString();
		entries[key] = { zh, model: "manual", updatedAt: now };
		writeAtomicJson(cacheFile, { version: 1, entries });
		return {
			ok: true,
			totalCached: Object.keys(entries).length,
			entry: { key, ...entries[key] },
		};
	});

	ctx.handle("i18n.deleteCacheEntry", (input) => {
		const key = input && typeof input === "object" && typeof input.key === "string" ? input.key.trim() : "";
		if (!key) return { ok: false, totalCached: Object.keys(readCache()).length };
		const entries = readCache();
		if (Object.prototype.hasOwnProperty.call(entries, key)) {
			delete entries[key];
			writeAtomicJson(cacheFile, { version: 1, entries });
		}
		return { ok: true, totalCached: Object.keys(entries).length };
	});

	const offEvents = ctx.events.on((event) => {
		if (event && typeof event.type === "string" && event.type.includes("plugin")) {
			ctx.events.emit("plugins-changed", {});
		}
	});

	return () => {
		offEvents();
	};
}

module.exports = {
	activate,
	collectPluginLocales,
	parseModelTranslationJson,
};
