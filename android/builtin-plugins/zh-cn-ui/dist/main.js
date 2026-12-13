// 简体中文界面插件：界面汉化 + 中文字体 + 中文排版适配 + 一键中英切换。
import { Translator, getMisses, isModelTranslatableText } from "./assets/translate.js";
import { startPlanFix, refitPlans } from "./assets/planfix.js";
import {
	FONT_GROUPS, LABELS, isInstalled, clearDetectCache, listLocalFamilies,
	loadImportedFonts, listImported, importFontFile, removeImported, unloadImportedFonts,
	captureBaseVars, buildCss,
} from "./assets/fonts.js";

// 本适配版面向 Windows：默认用微软雅黑 / 宋体，快捷键显示为 Ctrl+Shift+L。
const IS_MAC = /mac/i.test(navigator.platform || navigator.userAgent);
const MOD_COMBO = IS_MAC ? "⌘⇧L" : "Ctrl+Shift+L";

const KEY = "lhzh:settings";
const DEFAULTS = Object.freeze({
	lang: "zh",
	uiFont: IS_MAC ? "PingFang SC" : "Microsoft YaHei", uiLatin: "keep",
	proseFont: IS_MAC ? "PingFang SC" : "Microsoft YaHei", proseLatin: "keep",
	titleFont: IS_MAC ? "Songti SC" : "SimSun",
	codeFont: "",
	proseLeading: 1.75, proseTracking: 0, proseWeight: 400,
	autospace: true, trimPunct: true,
	smallText: 12,
	showSidebar: true, showTopBar: false,
	customFonts: [],
});

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`;

function load() {
	try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; }
	catch { return { ...DEFAULTS }; }
}
function persist(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} }

export function activate(ctx) {
	let s = load();
	const tr = new Translator();
	let backendConfig = { modelTranslateEnabled: false, model: null };
	let availableModels = [];
	let defaultModel = null;
	let cacheEntries = [];
	let cachePanelOpen = false;
	let cacheSearch = "";
	let totalCached = 0;
	let modelBusy = false;
	let modelStatusNote = "";
	const pendingQueue = new Set();
	const failedKeys = new Set();
	let flushTimer = null;

	const styleEl = document.createElement("style");
	styleEl.id = "lhzh-style";
	captureBaseVars();
	document.head.append(styleEl);

	const applyCss = () => { styleEl.textContent = buildCss(s, s.lang === "zh"); requestAnimationFrame(refitPlans); };
	// 教学计划图：中文标题按真实字宽换行（宿主按英文估宽，中文会溢出方框）
	startPlanFix();
	const applyLang = () => { if (s.lang === "zh") tr.start(); else tr.stop(); applyCss(); };

	const scheduleModelFlush = () => {
		if (!backendConfig.modelTranslateEnabled || s.lang !== "zh" || modelBusy || pendingQueue.size === 0) return;
		if (flushTimer) clearTimeout(flushTimer);
		flushTimer = setTimeout(() => {
			flushTimer = null;
			void flushModelQueue();
		}, 600);
	};

	const flushModelQueue = async () => {
		if (modelBusy || !backendConfig.modelTranslateEnabled || s.lang !== "zh" || pendingQueue.size === 0) return;
		const batch = [...pendingQueue].slice(0, 20);
		for (const k of batch) pendingQueue.delete(k);
		modelBusy = true;
		rerender();
		try {
			const res = await ctx.call("i18n.translateBatch", { texts: batch });
			if (res && res.translations && typeof res.translations === "object") {
				tr.mergeModelCache(res.translations);
				totalCached = typeof res.totalCached === "number" ? res.totalCached : tr.getCounts().modelCache;
				tr.rescan();
				modelStatusNote = res.added > 0 ? `已自动补齐并缓存 ${res.added} 条生词。` : "";
			}
		} catch (err) {
			for (const k of batch) failedKeys.add(k);
			modelStatusNote = err instanceof Error ? err.message : String(err);
		} finally {
			modelBusy = false;
			rerender();
			if (pendingQueue.size > 0 && backendConfig.modelTranslateEnabled) scheduleModelFlush();
		}
	};

	tr.setOnMiss((key) => {
		if (!backendConfig.modelTranslateEnabled || s.lang !== "zh") return;
		if (failedKeys.has(key) || pendingQueue.has(key)) return;
		pendingQueue.add(key);
		scheduleModelFlush();
	});

	const bootstrapBackend = async () => {
		try {
			const res = await ctx.call("i18n.bootstrap", {});
			if (!res || typeof res !== "object") return;
			if (res.config) backendConfig = res.config;
			if (Array.isArray(res.models)) availableModels = res.models;
			defaultModel = res.defaultModel ?? null;
			if (Array.isArray(res.cacheEntries)) cacheEntries = res.cacheEntries;
			if (res.pluginLocales) tr.setPluginLocales(res.pluginLocales);
			if (res.cache) tr.mergeModelCache(res.cache);
			totalCached = typeof res.totalCached === "number" ? res.totalCached : tr.getCounts().modelCache;
			tr.rescan();
			rerender();
		} catch {
			// Backend may be unavailable during early mount; local dict still works.
		}
	};

	applyLang();
	void bootstrapBackend();

	const offPluginEvents = typeof ctx.events?.on === "function"
		? ctx.events.on(() => { void bootstrapBackend(); })
		: () => {};
	ctx.cleanup(() => {
		if (flushTimer) clearTimeout(flushTimer);
		offPluginEvents();
		htmlObs.disconnect();
		tr.stop();
		styleEl.remove();
	});

	// 宿主外观设置（如「会话名称使用衬线体」）改的是 <html> 内联变量，跟着重算。
	const htmlObs = new MutationObserver(applyCss);
	htmlObs.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

	loadImportedFonts().then(() => { clearDetectCache(); applyCss(); rerender(); }).catch(() => {});

	const update = (patch, { render = true } = {}) => {
		const prevLang = s.lang;
		s = { ...s, ...patch };
		persist(s);
		if (s.lang !== prevLang) applyLang(); else applyCss();
		syncPlacements();
		if (render) rerender();
	};
	const toggle = () => update({ lang: s.lang === "zh" ? "en" : "zh" });

	// ── 切换按钮：侧边栏 / 会话顶栏 / 快捷键 ⌘⇧L ─────────────────
	ctx.registerAction({
		id: "toggle-language",
		name: "中文 / EN",
		icon: ICON,
		shortcut: { scope: "app", defaultBinding: "mod+shift+l" },
		run: toggle,
	});
	const placed = {};
	function syncPlacements() {
		const want = { sidebar: s.showSidebar, top: s.showTopBar };
		if (want.sidebar && !placed.sidebar) placed.sidebar = ctx.placeAction({ id: "lang-sidebar", actionId: "toggle-language", location: "sidebar" });
		if (!want.sidebar && placed.sidebar) { placed.sidebar(); delete placed.sidebar; }
		if (want.top && !placed.top) placed.top = ctx.placeAction({ id: "lang-top", actionId: "toggle-language", location: "top-bar", sessions: ["teaching", "practice"] });
		if (!want.top && placed.top) { placed.top(); delete placed.top; }
	}
	syncPlacements();

	// ── 设置页 ───────────────────────────────────────────────
	let rerender = () => {};
	let localFamilies = null;
	let imported = [];
	const refreshImported = async () => { imported = await listImported(); rerender(); };
	refreshImported();

	ctx.registerSettings((container, signal) => {
		const root = document.createElement("div");
		root.className = "lhzh";
		root.setAttribute("data-lhzh-skip", "");
		container.append(root);
		rerender = () => { if (!signal.aborted) render(root); };
		render(root);
		return () => { rerender = () => {}; container.replaceChildren(); };
	});

	function render(root) {
		const zh = s.lang === "zh";
		const L = (a, b) => (zh ? a : b);
		const scrollTop = root.closest("[class*=overflow]")?.scrollTop;
		root.replaceChildren();

		// 1. 语言
		const lang = section(root, L("界面语言", "Interface language"),
			L(`切换后立即生效；也可以用侧边栏按钮或快捷键 ${MOD_COMBO}（可在「键盘」设置中改键）。`,
				`Takes effect immediately. Also available from the sidebar button or ${MOD_COMBO} (rebind under Keyboard).`));
		lang.append(segmented([["zh", "简体中文"], ["en", "English"]], s.lang, (v) => update({ lang: v })));
		lang.append(
			toggleRow(L("在侧边栏显示切换按钮", "Show toggle in sidebar"), s.showSidebar, (v) => update({ showSidebar: v })),
			toggleRow(L("在会话顶栏显示切换按钮", "Show toggle in session top bar"), s.showTopBar, (v) => update({ showTopBar: v })),
		);

		// 2. 字体
		const fonts = section(root, L("字体", "Fonts"),
			L("中文字体接在西文字体之后，只作用于中文字符；如需西文也换成该字体，勾选「西文也用此字体」。字体设置在英文界面下同样生效（例如中文学习内容）。",
				"CJK fonts are chained after the Latin font and only affect Chinese characters unless you tick “use for Latin text too”. They also apply in English mode, e.g. for Chinese study content."));
		fonts.append(
			fontRow(L("界面字体", "Interface font"), "uiFont", { latinKey: "uiLatin", latinLabel: L("西文也用此字体（取代等宽 JetBrains Mono）", "Use for Latin text too (replaces JetBrains Mono)") }),
			fontRow(L("正文字体（教学内容、输入框）", "Reading font (lessons, inputs)"), "proseFont", { latinKey: "proseLatin", latinLabel: L("西文也用此字体（取代「外观」中的阅读字体）", "Use for Latin text too (overrides Appearance reading font)") }),
			fontRow(L("标题字体（会话名称）", "Title font (session names)"), "titleFont", { follow: L("跟随正文字体", "Same as reading font") }),
			fontRow(L("代码中的中文", "Chinese inside code"), "codeFont", { follow: L("跟随界面字体", "Same as interface font") }),
		);

		const tools = el("div", "lhzh-tools");
		const imp = button(L("导入字体文件…", "Import font file…"), () => file.click());
		const file = el("input");
		file.type = "file"; file.accept = ".ttf,.otf,.woff,.woff2"; file.multiple = true; file.hidden = true;
		file.onchange = async () => {
			const msgs = [];
			for (const f of file.files) {
				try { msgs.push("✓ " + await importFontFile(f)); }
				catch (e) { msgs.push(`✗ ${f.name}: ${e?.message || e}`); }
			}
			note.textContent = msgs.join("  ");
			refreshImported();
		};
		const scan = button(localFamilies ? L(`已读取 ${localFamilies.length} 个本机字体`, `${localFamilies.length} local families`) : L("读取本机全部字体", "List all installed fonts"), async () => {
			localFamilies = await listLocalFamilies();
			if (!localFamilies.length) note.textContent = L("当前环境无法枚举本机字体，可直接在下方输入字体名称。", "Font enumeration is unavailable here; type a family name below instead.");
			rerender();
		});
		const custom = el("input", "lhzh-input");
		custom.placeholder = L("输入已安装字体的名称，例如 LXGW WenKai", "Type an installed family, e.g. LXGW WenKai");
		const addCustom = button(L("添加", "Add"), () => {
			const v = custom.value.trim();
			if (!v) return;
			clearDetectCache();
			update({ customFonts: [...new Set([...s.customFonts, v])] });
		});
		custom.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addCustom.click(); } };
		const note = el("div", "lhzh-note");
		tools.append(imp, scan, file);
		const customRow = el("div", "lhzh-tools");
		customRow.append(custom, addCustom);
		fonts.append(tools, customRow, note);

		if (imported.length || s.customFonts.length) {
			const list = el("div", "lhzh-chips");
			for (const r of imported) list.append(chip(`${r.family} · ${L("已导入", "imported")} ${(r.size / 1048576).toFixed(1)}MB`, async () => { await removeImported(r.family); refreshImported(); applyCss(); }));
			for (const f of s.customFonts) list.append(chip(`${f} · ${L("自定义", "custom")}`, () => update({ customFonts: s.customFonts.filter((x) => x !== f) })));
			fonts.append(list);
		}

		// 3. 排版
		const type = section(root, L("中文排版", "Chinese typography"), L("针对中文阅读优化的细节，随时可调。", "Reading tweaks tuned for Chinese text."));
		type.append(
			sliderRow(L("正文行高", "Reading line height"), "proseLeading", 0, 2.4, 0.05, (v) => (v ? v.toFixed(2) : L("跟随应用", "App default")), { min: 1.3 }),
			sliderRow(L("正文字间距", "Reading letter spacing"), "proseTracking", 0, 0.15, 0.01, (v) => (v ? `${v.toFixed(2)}em` : L("默认", "Default"))),
			selectRow(L("正文字重", "Reading weight"), "proseWeight", [[300, L("细", "Light")], [400, L("常规", "Regular")], [500, L("中等", "Medium")], [600, L("半粗", "Semibold")]]),
			toggleRow(L("中西文之间自动加空隙", "Auto spacing between Chinese and Latin"), s.autospace, (v) => update({ autospace: v })),
			toggleRow(L("标点挤压（行首行尾标点更紧凑）", "Trim CJK punctuation spacing"), s.trimPunct, (v) => update({ trimPunct: v })),
		);

		// 4. 界面适配
		const fit = section(root, L("界面适配", "Layout"), L("中文在等宽小字号下偏小、偏挤，以下选项只在中文界面下生效。", "Only applied while the interface is in Chinese."));
		fit.append(
			selectRow(L("界面小字号", "Small UI text"), "smallText", [[0, L("保持 11px", "Keep 11px")], [12, "12px"], [12.5, "12.5px"], [13, "13px"]]),
		);

		// 5. 词典与模型自动补齐
		const dict = section(root, L("词典与模型自动补齐", "Dictionary & Model Auto-Translation"),
			L("优先使用插件自带翻译与本地词典；开启模型补齐后，仅针对菜单、按钮、设置项等界面生词调用所选模型并缓存，教材、聊天内容与用户输入始终保留原文。",
				"Prefers plugin-provided locales and the local dictionary. When enabled, only UI chrome misses are translated by your selected model and cached; textbooks, chat messages, and user input stay untouched."));

		dict.append(
			toggleRow(L("启用模型自动补齐生词", "Enable model auto-translation for UI misses"), backendConfig.modelTranslateEnabled, async (v) => {
				try {
					const res = await ctx.call("i18n.setConfig", { modelTranslateEnabled: v });
					if (res?.config) backendConfig = res.config;
					failedKeys.clear();
					modelStatusNote = v ? L("已开启模型补齐，将自动翻译界面生词并缓存。", "Enabled; UI misses will be translated and cached.") : "";
					if (v) {
						if (availableModels.length === 0) await bootstrapBackend();
						tr.rescan();
						scheduleModelFlush();
					}
				} catch (err) {
					modelStatusNote = err instanceof Error ? err.message : String(err);
				}
				rerender();
			}),
		);

		const modelRow = el("div", "lhzh-row");
		const modelHead = el("div", "lhzh-row-head");
		modelHead.append(el("span", "lhzh-label", L("翻译模型", "Translation model")));
		const modelSel = el("select", "lhzh-select");
		const autoLabel = defaultModel
			? L(`自动选择（当前：${defaultModel.name || defaultModel.id}）`, `Auto (${defaultModel.name || defaultModel.id})`)
			: L("自动选择可用模型", "Auto-select available model");
		const autoOpt = el("option", null, autoLabel);
		autoOpt.value = "";
		modelSel.append(autoOpt);
		for (const m of availableModels) {
			const o = el("option", null, `${m.name} (${m.provider})`);
			o.value = `${m.provider}::${m.id}`;
			modelSel.append(o);
		}
		modelSel.value = backendConfig.model ? `${backendConfig.model.provider}::${backendConfig.model.id}` : "";
		modelSel.onchange = async () => {
			const val = modelSel.value;
			const nextModel = val
				? { provider: val.slice(0, val.indexOf("::")), id: val.slice(val.indexOf("::") + 2) }
				: null;
			try {
				const res = await ctx.call("i18n.setConfig", { model: nextModel });
				if (res?.config) backendConfig = res.config;
				failedKeys.clear();
			} catch (err) {
				modelStatusNote = err instanceof Error ? err.message : String(err);
			}
			rerender();
		};
		const refreshModelsBtn = button(L("刷新模型", "Refresh"), async () => {
			await bootstrapBackend();
			modelStatusNote = availableModels.length > 0
				? L(`已刷新，共发现 ${availableModels.length} 个可用模型。`, `Refreshed; found ${availableModels.length} available models.`)
				: L("未检测到已配置凭据的模型。", "No configured models found.");
			rerender();
		});
		modelHead.append(modelSel, refreshModelsBtn);
		modelRow.append(modelHead);
		dict.append(modelRow);

		const counts = tr.getCounts();
		const misses = getMisses();
		const stats = el("div", "lhzh-note",
			L(`插件自带词条 ${counts.pluginLocales} · 模型缓存 ${totalCached} · 当前未翻译生词 ${misses.length}`,
				`Plugin locales ${counts.pluginLocales} · Model cache ${totalCached} · Untranslated ${misses.length}`));

		const dictTools = el("div", "lhzh-tools");
		const fillNow = button(
			modelBusy ? L("正在补齐…", "Translating…") : L("立即补齐当前生词", "Translate misses now"),
			async () => {
				if (modelBusy) return;
				if (!backendConfig.modelTranslateEnabled) {
					dnote.textContent = L("请先开启「启用模型自动补齐生词」。", "Enable model auto-translation first.");
					return;
				}
				failedKeys.clear();
				for (const k of getMisses()) {
					if (isModelTranslatableText(k)) pendingQueue.add(k);
				}
				if (pendingQueue.size === 0) {
					dnote.textContent = L("当前没有需要模型补齐的界面生词。", "No untranslated UI strings queued.");
					return;
				}
				await flushModelQueue();
			},
		);
		const clearBtn = button(L("清空模型缓存", "Clear model cache"), async () => {
			try {
				await ctx.call("i18n.clearCache", {});
				tr.clearModelCache();
				cacheEntries = [];
				totalCached = 0;
				failedKeys.clear();
				modelStatusNote = L("已清空模型翻译缓存。", "Cleared model translation cache.");
				tr.stop();
				if (s.lang === "zh") tr.start();
			} catch (err) {
				modelStatusNote = err instanceof Error ? err.message : String(err);
			}
			rerender();
		});
		const retryFailedBtn = failedKeys.size > 0
			? button(L(`重试失败项（${failedKeys.size}）`, `Retry failed (${failedKeys.size})`), async () => {
				if (modelBusy) return;
				for (const k of failedKeys) pendingQueue.add(k);
				failedKeys.clear();
				await flushModelQueue();
			})
			: null;
		const manageCacheBtn = button(
			cachePanelOpen ? L("收起缓存管理", "Hide cache") : L(`管理缓存词条（${totalCached}）`, `Manage cache (${totalCached})`),
			async () => {
				cachePanelOpen = !cachePanelOpen;
				if (cachePanelOpen && cacheEntries.length === 0 && totalCached > 0) {
					await bootstrapBackend();
				}
				rerender();
			},
		);
		dictTools.append(
			fillNow,
			...(retryFailedBtn ? [retryFailedBtn] : []),
			manageCacheBtn,
			clearBtn,
			button(L(`复制未翻译文本（${misses.length} 条）`, `Copy untranslated (${misses.length})`), async () => {
				const text = getMisses().join("\n");
				try { await navigator.clipboard.writeText(text); dnote.textContent = L("已复制到剪贴板。", "Copied."); }
				catch { dnote.textContent = text; }
			}),
			button(L("恢复全部默认设置", "Reset all settings"), () => update({ ...DEFAULTS, lang: s.lang })),
		);
		const dnote = el("div", "lhzh-note", modelStatusNote);
		dict.append(stats, dictTools, dnote);

		if (cachePanelOpen) {
			const cacheBox = el("div", "lhzh-row");
			const searchInput = el("input", "lhzh-input");
			searchInput.placeholder = L("搜索英文原文或中文译文…", "Search English key or Chinese translation…");
			searchInput.value = cacheSearch;
			searchInput.oninput = () => {
				cacheSearch = searchInput.value;
				rerender();
			};
			cacheBox.append(searchInput);

			const q = cacheSearch.trim().toLowerCase();
			const filtered = q
				? cacheEntries.filter((e) => e.key.toLowerCase().includes(q) || e.zh.toLowerCase().includes(q))
				: cacheEntries;
			const visible = filtered.slice(0, 50);

			if (visible.length === 0) {
				cacheBox.append(el("div", "lhzh-note", L("暂无匹配的缓存词条。", "No matching cached entries.")));
			} else {
				for (const item of visible) {
					const row = el("div", "lhzh-tools");
					const keyLabel = el("span", "lhzh-note", item.key);
					keyLabel.setAttribute("data-lhzh-skip", "");
					keyLabel.style.flex = "1 1 160px";
					keyLabel.style.wordBreak = "break-word";
					const zhInput = el("input", "lhzh-input");
					zhInput.value = item.zh;
					zhInput.style.flex = "1 1 140px";
					const saveEntryBtn = button(L("保存", "Save"), async () => {
						const nextZh = zhInput.value.trim();
						if (!nextZh) return;
						try {
							const res = await ctx.call("i18n.updateCacheEntry", { key: item.key, zh: nextZh });
							item.zh = nextZh;
							tr.mergeModelCache({ [item.key]: nextZh });
							totalCached = typeof res?.totalCached === "number" ? res.totalCached : totalCached;
							tr.rescan();
							modelStatusNote = L(`已更新「${item.key}」的译文。`, `Updated "${item.key}".`);
						} catch (err) {
							modelStatusNote = err instanceof Error ? err.message : String(err);
						}
						rerender();
					});
					const delEntryBtn = button(L("删除", "Delete"), async () => {
						try {
							const res = await ctx.call("i18n.deleteCacheEntry", { key: item.key });
							cacheEntries = cacheEntries.filter((x) => x.key !== item.key);
							totalCached = typeof res?.totalCached === "number" ? res.totalCached : cacheEntries.length;
							tr.clearModelCache();
							const nextMap = {};
							for (const e of cacheEntries) nextMap[e.key] = e.zh;
							tr.mergeModelCache(nextMap);
							tr.stop();
							if (s.lang === "zh") tr.start();
						} catch (err) {
							modelStatusNote = err instanceof Error ? err.message : String(err);
						}
						rerender();
					});
					row.append(keyLabel, zhInput, saveEntryBtn, delEntryBtn);
					cacheBox.append(row);
				}
				if (filtered.length > 50) {
					cacheBox.append(el("div", "lhzh-note", L(`仅展示前 50 条（共 ${filtered.length} 条匹配）。`, `Showing first 50 of ${filtered.length} matches.`)));
				}
			}
			dict.append(cacheBox);
		}

		if (scrollTop) requestAnimationFrame(() => { const sc = root.closest("[class*=overflow]"); if (sc) sc.scrollTop = scrollTop; });

		// ── 组件 ──
		function fontRow(label, key, { latinKey, latinLabel, follow } = {}) {
			const row = el("div", "lhzh-row lhzh-font");
			const head = el("div", "lhzh-row-head");
			head.append(el("span", "lhzh-label", label));
			const sel = el("select", "lhzh-select");
			const opt = (value, text, parent = sel) => { const o = el("option", null, text); o.value = value; parent.append(o); return o; };
			opt("", follow || L(IS_MAC ? "系统默认（苹方 / 雅黑）" : "系统默认（微软雅黑 / 宋体）", "System default"));
			const known = new Set([""]);
			const group = (title, list) => {
				if (!list.length) return;
				const g = el("optgroup"); g.label = title; sel.append(g);
				for (const [fam, zhName] of list) {
					if (known.has(fam) && title !== L("全部已安装字体", "All installed")) continue;
					known.add(fam);
					const ok = isInstalled(fam);
					opt(fam, `${zh ? zhName : fam}${zh && zhName !== fam ? `  ${fam}` : ""}${ok ? "" : L("（未安装）", " (not installed)")}`, g);
				}
			};
			group(L("已导入", "Imported"), imported.map((r) => [r.family, r.family]));
			group(L("自定义", "Custom"), s.customFonts.map((f) => [f, f]));
			for (const g of FONT_GROUPS) group(L(g.zh, g.en), g.fonts);
			if (localFamilies?.length) group(L("全部已安装字体", "All installed"), localFamilies.filter((f) => !known.has(f)).map((f) => [f, LABELS.get(f) || f]));
			if (s[key] && !known.has(s[key])) opt(s[key], s[key]);
			sel.value = s[key] || "";
			sel.onchange = () => update({ [key]: sel.value });
			head.append(sel);
			row.append(head);
			const fam = s[key] || (key === "titleFont" ? s.proseFont : key === "codeFont" ? s.uiFont : "");
			const pv = el("div", "lhzh-preview", "学而时习之，不亦说乎？The quick brown fox · 0123");
			pv.style.fontFamily = `${fam ? `"${fam}", ` : ""}"${IS_MAC ? "PingFang SC" : "Microsoft YaHei"}", sans-serif`;
			if (fam && !isInstalled(fam)) {
				pv.append(el("span", "lhzh-warn", L(" ← 未检测到此字体，将使用系统回退。Windows 自带字体可在「设置 → 个性化 → 字体」中查看。", " ← not detected; falls back to system font. Installed fonts are listed under Settings → Personalization → Fonts.")));
			}
			row.append(pv);
			if (latinKey) row.append(toggleRow(latinLabel, s[latinKey] === "cjk", (v) => update({ [latinKey]: v ? "cjk" : "keep" }), true));
			return row;
		}
		function sliderRow(label, key, off, max, step, fmt, { min } = {}) {
			const row = el("div", "lhzh-row");
			const head = el("div", "lhzh-row-head");
			const val = el("span", "lhzh-value", fmt(s[key]));
			const r = el("input", "lhzh-range");
			r.type = "range"; r.min = String(min ?? off); r.max = String(max); r.step = String(step);
			r.value = String(s[key] || off);
			const offBtn = button(L("默认", "Default"), () => update({ [key]: 0 }));
			offBtn.classList.add("lhzh-mini");
			r.oninput = () => { const v = Number(r.value); val.textContent = fmt(v); update({ [key]: v }, { render: false }); };
			head.append(el("span", "lhzh-label", label), val);
			const ctl = el("div", "lhzh-tools"); ctl.append(r, offBtn);
			row.append(head, ctl);
			return row;
		}
		function selectRow(label, key, options) {
			const row = el("div", "lhzh-row");
			const head = el("div", "lhzh-row-head");
			const sel = el("select", "lhzh-select");
			for (const [v, t] of options) { const o = el("option", null, t); o.value = String(v); sel.append(o); }
			sel.value = String(s[key]);
			sel.onchange = () => update({ [key]: Number(sel.value) });
			head.append(el("span", "lhzh-label", label), sel);
			row.append(head);
			return row;
		}
	}

	ctx.cleanup(() => {
		tr.stop();
		htmlObs.disconnect();
		styleEl.remove();
		unloadImportedFonts();
		for (const k of Object.keys(placed)) placed[k]();
	});
}

// ── DOM 小工具 ─────────────────────────────────────────────
function el(tag, cls, text) {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}
function section(root, title, desc) {
	const sec = el("section", "lhzh-section");
	sec.append(el("h3", "lhzh-h", title));
	if (desc) sec.append(el("p", "lhzh-desc", desc));
	root.append(sec);
	return sec;
}
function button(text, onClick) {
	const b = el("button", "lhzh-btn", text);
	b.type = "button";
	b.onclick = onClick;
	return b;
}
function segmented(options, value, onChange) {
	const wrap = el("div", "lhzh-seg");
	wrap.setAttribute("role", "radiogroup");
	for (const [v, t] of options) {
		const b = el("button", "lhzh-seg-btn" + (v === value ? " is-on" : ""), t);
		b.type = "button";
		b.setAttribute("role", "radio");
		b.setAttribute("aria-checked", String(v === value));
		b.onclick = () => onChange(v);
		wrap.append(b);
	}
	return wrap;
}
function toggleRow(label, on, onChange, sub = false) {
	const row = el("label", "lhzh-toggle" + (sub ? " is-sub" : ""));
	const cb = el("input");
	cb.type = "checkbox";
	cb.checked = !!on;
	cb.onchange = () => onChange(cb.checked);
	row.append(cb, el("span", null, label));
	return row;
}
function chip(text, onRemove) {
	const c = el("span", "lhzh-chip", text);
	const x = el("button", "lhzh-chip-x", "×");
	x.type = "button";
	x.title = "remove";
	x.onclick = onRemove;
	c.append(x);
	return c;
}
