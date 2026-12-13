import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const backend = require("../android/builtin-plugins/zh-cn-ui/dist/backend.cjs") as {
	activate(ctx: unknown): () => void;
	collectPluginLocales(dir: string): Record<string, string>;
	parseModelTranslationJson(raw: string, requested: string[]): Record<string, string>;
};
const { ensureBuiltinPlugins } = require("../android/runtime/entry.cjs") as {
	ensureBuiltinPlugins(dataDir: string, serverDir: string): void;
};

describe("zh-cn-ui v2.0.0: backend, tiered priority, model cache & Android auto-upgrade", () => {
	it("parses model JSON replies safely and rejects unrequested keys", () => {
		const parsed = backend.parseModelTranslationJson(
			'```json\n{"Create a Path": "创建学习路径", "Injected": "忽略"}\n```',
			["Create a Path"],
		);
		assert.deepEqual({ ...parsed }, { "Create a Path": "创建学习路径" });
	});

	it("discovers sibling plugin locales, gates model translation until enabled, and caches results", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-zhcn-"));
		try {
			const pluginsRoot = path.join(tmp, "plugins");
			const zhDir = path.join(pluginsRoot, "zh-cn-ui", "dist");
			const dataDir = path.join(pluginsRoot, "zh-cn-ui", "data");
			const lpAssets = path.join(pluginsRoot, "learning-path", "dist", "assets");
			await fsp.mkdir(zhDir, { recursive: true });
			await fsp.mkdir(dataDir, { recursive: true });
			await fsp.mkdir(lpAssets, { recursive: true });
			await fsp.writeFile(
				path.join(lpAssets, "zh-CN.json"),
				JSON.stringify({ "Create a Path": "创建学习路径", "Refine Path": "优化路径" }),
				"utf8",
			);

			const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
			let inferenceCalls = 0;

			const mockCtx = {
				directory: zhDir,
				dataDirectory: dataDir,
				signal: new AbortController().signal,
				handle(name: string, fn: (input: unknown) => unknown | Promise<unknown>) {
					handlers.set(name, fn);
					return () => handlers.delete(name);
				},
				events: {
					on: () => () => {},
					emit: () => {},
				},
				inference: {
					async catalog() {
						return {
							providers: [{ id: "openai", name: "OpenAI" }],
							models: [{ provider: "openai", id: "gpt-4o-mini", name: "GPT-4o mini" }],
						};
					},
					async complete() {
						inferenceCalls++;
						return {
							stopReason: "stop",
							content: [{ type: "text", text: JSON.stringify({ "Export Bundle": "导出学习包" }) }],
						};
					},
				},
			};

			const cleanup = backend.activate(mockCtx);
			try {
				const boot = (await handlers.get("i18n.bootstrap")!({})) as {
					config: { modelTranslateEnabled: boolean };
					pluginLocales: Record<string, string>;
					models: Array<{ provider: string; id: string }>;
				};
				assert.equal(boot.config.modelTranslateEnabled, false);
				assert.equal(boot.pluginLocales["Create a Path"], "创建学习路径");
				assert.equal(boot.models.length, 1);

				// Disabled by default -> zero inference calls
				const skipped = (await handlers.get("i18n.translateBatch")!({ texts: ["Export Bundle"] })) as {
					skipped?: boolean;
				};
				assert.equal(skipped.skipped, true);
				assert.equal(inferenceCalls, 0);

				// Enable model translation -> calls inference once, then hits disk cache
				await handlers.get("i18n.setConfig")!({ modelTranslateEnabled: true });
				const res1 = (await handlers.get("i18n.translateBatch")!({ texts: ["Export Bundle"] })) as {
					translations: Record<string, string>;
					added: number;
					totalCached: number;
				};
				assert.equal(res1.added, 1);
				assert.equal(res1.translations["Export Bundle"], "导出学习包");
				assert.equal(inferenceCalls, 1);

				const res2 = (await handlers.get("i18n.translateBatch")!({ texts: ["Export Bundle"] })) as {
					added: number;
					translations: Record<string, string>;
				};
				assert.equal(res2.added, 0);
				assert.equal(res2.translations["Export Bundle"], "导出学习包");
				assert.equal(inferenceCalls, 1);

				await handlers.get("i18n.clearCache")!({});
				const bootAfter = (await handlers.get("i18n.bootstrap")!({})) as { totalCached: number };
				assert.equal(bootAfter.totalCached, 0);
			} finally {
				cleanup();
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("auto-upgrades existing zh-cn-ui 1.1.1 to 2.0.0 including backend.cjs", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-zhcn-upgrade-"));
		try {
			const dataDir = path.join(tmp, "data");
			const oldDist = path.join(dataDir, "plugins", "zh-cn-ui", "dist");
			await fsp.mkdir(oldDist, { recursive: true });
			await fsp.writeFile(path.join(oldDist, "manifest.json"), JSON.stringify({ id: "zh-cn-ui", version: "1.1.1" }));

			// Point serverDir to android/ which contains builtin-plugins/zh-cn-ui/dist
			const androidRoot = path.resolve("android");
			ensureBuiltinPlugins(dataDir, androidRoot);

			const upgradedManifest = JSON.parse(
				await fsp.readFile(path.join(oldDist, "manifest.json"), "utf8"),
			) as { version: string; backend?: string };
			assert.equal(upgradedManifest.version, "2.0.3");
			assert.equal(upgradedManifest.backend, "backend.cjs");
			assert.equal(fs.existsSync(path.join(oldDist, "backend.cjs")), true);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("translates Exams, Library, and backup summary with exams count via dict.js", async () => {
		const { lookupTiered } = await import("../android/builtin-plugins/zh-cn-ui/dist/assets/translate.js");
		assert.equal(lookupTiered("Exams", new Map(), new Map()), "考试日程");
		assert.equal(lookupTiered("Library", new Map(), new Map()), "资料库");
		assert.equal(
			lookupTiered("3 sessions · 12 knowledge records · 2 exams · 1 prompt overrides · settings included", new Map(), new Map()),
			"3 个会话 · 12 条知识记录 · 2 场考试 · 1 个提示词覆盖 · 包含设置",
		);
	});

	it("filters unconfigured providers, selects defaultModel, and calls inference with purpose=user", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-zhcn-model-"));
		try {
			const backendMod = require("../android/builtin-plugins/zh-cn-ui/dist/backend.cjs") as {
				activate: (ctx: unknown) => () => void;
			};
			const handlers = new Map<string, (input: unknown) => Promise<unknown> | unknown>();
			let seenModel: unknown = null;
			let seenPurpose: unknown = null;
			const dispose = backendMod.activate({
				directory: path.join(tmp, "plugins", "zh-cn-ui", "dist"),
				dataDirectory: path.join(tmp, "data"),
				signal: new AbortController().signal,
				handle: (name: string, fn: (input: unknown) => unknown) => { handlers.set(name, fn); return () => {}; },
				events: { on: () => () => {}, emit: () => {} },
				inference: {
					catalog: async () => ({
						providers: [
							{ id: "unconfigured", keyPresent: false },
							{ id: "openai", keyPresent: true },
						],
						models: [
							{ provider: "unconfigured", id: "bad-model", name: "Bad" },
							{ provider: "openai", id: "gpt-4o-mini", name: "GPT-4o Mini" },
						],
						slots: { cheap: { model: { provider: "openai", id: "gpt-4o-mini" } } },
					}),
					complete: async (req: { model: unknown; purpose: unknown }) => {
						seenModel = req.model;
						seenPurpose = req.purpose;
						return {
							stopReason: "stop",
							content: [{ type: "text", text: JSON.stringify({ "Course Schedule": "课程表" }) }],
						};
					},
				},
			});
			const boot = await handlers.get("i18n.bootstrap")!({}) as {
				models: Array<{ provider: string; id: string }>;
				defaultModel: { provider: string; id: string } | null;
			};
			assert.deepEqual(boot.models.map((m) => `${m.provider}/${m.id}`), ["openai/gpt-4o-mini"]);
			assert.deepEqual(boot.defaultModel && `${boot.defaultModel.provider}/${boot.defaultModel.id}`, "openai/gpt-4o-mini");

			await handlers.get("i18n.setConfig")!({ modelTranslateEnabled: true });
			const trRes = await handlers.get("i18n.translateBatch")!({ texts: ["Course Schedule"] }) as {
				translations: Record<string, string>;
			};
			assert.deepEqual(seenModel, { provider: "openai", id: "gpt-4o-mini" });
			assert.equal(seenPurpose, "user");
			assert.equal(trRes.translations["Course Schedule"], "课程表");

			const updRes = await handlers.get("i18n.updateCacheEntry")!({ key: "Course Schedule", zh: "课程日程" }) as {
				ok: boolean;
				totalCached: number;
				entry: { zh: string; model: string };
			};
			assert.equal(updRes.ok, true);
			assert.equal(updRes.entry.zh, "课程日程");
			assert.equal(updRes.entry.model, "manual");

			const boot2 = await handlers.get("i18n.bootstrap")!({}) as {
				cacheEntries: Array<{ key: string; zh: string }>;
			};
			assert.equal(boot2.cacheEntries[0]?.key, "Course Schedule");
			assert.equal(boot2.cacheEntries[0]?.zh, "课程日程");
			dispose();
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
