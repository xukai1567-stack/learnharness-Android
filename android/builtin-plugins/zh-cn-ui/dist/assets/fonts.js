// 字体与中文排版：字体目录、安装检测、导入字体文件（IndexedDB）、生成覆盖样式。

export const FONT_GROUPS = [
	{ zh: "黑体（无衬线）", en: "Sans-serif", fonts: [
		["PingFang SC", "苹方"],
		["Hiragino Sans GB", "冬青黑体"],
		["Heiti SC", "黑体-简"],
		["STHeiti", "华文黑体"],
		["Lantinghei SC", "兰亭黑-简"],
		["Yuanti SC", "圆体-简"],
		["Source Han Sans SC", "思源黑体"],
		["Noto Sans SC", "Noto Sans SC"],
		["Noto Sans CJK SC", "Noto Sans CJK SC"],
		["HarmonyOS Sans SC", "鸿蒙黑体"],
		["MiSans", "MiSans"],
		["Alibaba PuHuiTi 3.0", "阿里巴巴普惠体 3.0"],
		["OPPOSans", "OPPOSans"],
		["Smiley Sans", "得意黑"],
		["Microsoft YaHei", "微软雅黑"],
		["DengXian", "等线"],
		["SimHei", "黑体"],
	] },
	{ zh: "宋体 / 明体（衬线）", en: "Serif", fonts: [
		["Songti SC", "宋体-简"],
		["STSong", "华文宋体"],
		["STZhongsong", "华文中宋"],
		["STFangsong", "华文仿宋"],
		["Source Han Serif SC", "思源宋体"],
		["Noto Serif SC", "Noto Serif SC"],
		["Noto Serif CJK SC", "Noto Serif CJK SC"],
		["LXGW Neo ZhiSong", "霞鹜新致宋"],
		["SimSun", "宋体"],
		["FangSong", "仿宋"],
	] },
	{ zh: "楷体 / 手写", en: "Kai / handwriting", fonts: [
		["LXGW WenKai", "霞鹜文楷"],
		["LXGW WenKai Screen", "霞鹜文楷 屏幕阅读版"],
		["LXGW WenKai Mono", "霞鹜文楷 等宽"],
		["Kaiti SC", "楷体-简"],
		["STKaiti", "华文楷体"],
		["KaiTi", "楷体"],
		["HanziPen SC", "翩翩体-简"],
		["Hannotate SC", "手札体-简"],
		["Wawati SC", "娃娃体-简"],
		["Xingkai SC", "行楷-简"],
		["STXingkai", "华文行楷"],
	] },
	{ zh: "书法 / 装饰", en: "Display", fonts: [
		["Baoli SC", "报隶-简"],
		["Libian SC", "隶变-简"],
		["Weibei SC", "魏碑-简"],
		["STLiti", "华文隶书"],
		["STXinwei", "华文新魏"],
		["STCaiyun", "华文彩云"],
		["STHupo", "华文琥珀"],
	] },
	{ zh: "等宽（适合代码）", en: "Monospace", fonts: [
		["Sarasa Mono SC", "更纱黑体 等宽"],
		["Maple Mono NF CN", "Maple Mono 中文版"],
		["LXGW WenKai Mono", "霞鹜文楷 等宽"],
	] },
];

export const LABELS = new Map(FONT_GROUPS.flatMap((g) => g.fonts));

// ── 安装检测：比较带候选字体与仅回退字体时的中文宽度 ─────────────
let canvas;
const detectCache = new Map();
export function isInstalled(family) {
	if (!family) return true;
	if (detectCache.has(family)) return detectCache.get(family);
	canvas ||= document.createElement("canvas");
	const ctx = canvas.getContext("2d");
	const sample = "永和九年岁在癸丑暮春之初会于会稽山阴之兰亭 Wg";
	let ok = false;
	for (const base of ["monospace", "serif", "sans-serif"]) {
		ctx.font = `72px ${base}`;
		const a = ctx.measureText(sample).width;
		ctx.font = `72px "${family.replace(/"/g, "")}", ${base}`;
		const b = ctx.measureText(sample).width;
		if (Math.abs(a - b) > 0.5) { ok = true; break; }
	}
	if (importedFamilies.has(family)) ok = true;
	detectCache.set(family, ok);
	return ok;
}
export function clearDetectCache() { detectCache.clear(); }

/** Electron/Chromium 的本地字体枚举（可能无权限，失败时返回空）。 */
export async function listLocalFamilies() {
	try {
		if (typeof window.queryLocalFonts !== "function") return [];
		const fonts = await window.queryLocalFonts();
		return [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b, "zh"));
	} catch { return []; }
}

// ── 导入字体文件：存进 IndexedDB，每次启动用 FontFace 注册 ─────────
const DB = "lhzh-fonts", STORE = "fonts";
const importedFamilies = new Set();
const loadedFaces = [];
function db() {
	return new Promise((res, rej) => {
		const r = indexedDB.open(DB, 1);
		r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "family" });
		r.onsuccess = () => res(r.result);
		r.onerror = () => rej(r.error);
	});
}
async function tx(mode, fn) {
	const d = await db();
	return new Promise((res, rej) => {
		const t = d.transaction(STORE, mode);
		const out = fn(t.objectStore(STORE));
		t.oncomplete = () => { d.close(); res(out && out.result !== undefined ? out.result : out); };
		t.onerror = () => { d.close(); rej(t.error); };
	});
}
export async function listImported() {
	try { return (await tx("readonly", (s) => s.getAll())) || []; } catch { return []; }
}
export async function loadImportedFonts() {
	for (const rec of await listImported()) await registerFace(rec.family, rec.data);
}
async function registerFace(family, data) {
	if (importedFamilies.has(family)) return;
	const face = new FontFace(family, data, { display: "swap" });
	await face.load();
	document.fonts.add(face);
	loadedFaces.push(face);
	importedFamilies.add(family);
	detectCache.delete(family);
}
export async function importFontFile(file) {
	const data = await file.arrayBuffer();
	let family = file.name.replace(/\.(ttf|otf|woff2?|ttc)$/i, "").trim() || "Imported font";
	family = `${family}`;
	await registerFace(family, data); // 先确认能解析，再保存
	await tx("readwrite", (s) => s.put({ family, data, name: file.name, size: file.size, added: Date.now() }));
	return family;
}
export async function removeImported(family) {
	await tx("readwrite", (s) => s.delete(family));
	for (const f of loadedFaces) if (f.family.replace(/"/g, "") === family) document.fonts.delete(f);
	importedFamilies.delete(family);
	detectCache.delete(family);
}
export function unloadImportedFonts() {
	for (const f of loadedFaces) document.fonts.delete(f);
	loadedFaces.length = 0;
	importedFamilies.clear();
}

// ── 生成覆盖样式 ───────────────────────────────────────────────
const q = (f) => `"${String(f).replace(/["\\]/g, "")}"`;
// 本适配版面向 Windows：系统中文回退以西文字体为主，macOS 字体接在后面。
const SYS_CJK_SANS = `"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "SimHei"`;
const SYS_CJK_SERIF = `"SimSun", "Songti SC", "STSong", "Noto Serif CJK SC", "Microsoft YaHei"`;

/** 取 next/font 注入的原始字体变量（只读一次，之后我们会覆盖它们）。 */
let baseVars = null;
export function captureBaseVars() {
	if (baseVars) return baseVars;
	const cs = getComputedStyle(document.documentElement);
	const read = (n, fb) => (cs.getPropertyValue(n).trim() || fb).replace(/,\s*"?lhzh-[^,]*$/, "");
	baseVars = {
		jetbrains: read("--font-jetbrains", `"JetBrains Mono"`),
		sans3: read("--font-sans3", `"Source Sans 3"`),
	};
	return baseVars;
}

function stack(choice, fallback) {
	return choice ? `${q(choice)}, ${fallback}` : fallback;
}

export function buildCss(s, zhActive) {
	const b = captureBaseVars();
	const uiCjk = stack(s.uiFont, SYS_CJK_SANS);
	const proseCjk = stack(s.proseFont, SYS_CJK_SANS);
	const titleCjk = stack(s.titleFont || s.proseFont, SYS_CJK_SERIF);
	const codeCjk = stack(s.codeFont || s.uiFont, SYS_CJK_SANS);
	const r = [];
	// 1) 中文回退：把中文字体接在西文字体之后、通用族之前，西文保持原样。
	r.push(`:root:root {
	--lhzh-ui-cjk: ${uiCjk};
	--lhzh-prose-cjk: ${proseCjk};
	--font-jetbrains: ${b.jetbrains}, ${codeCjk} !important;
	--font-sans3: ${b.sans3}, ${proseCjk} !important;
}`);
	// 2) 界面：可选「整体使用所选中文字体」（西文也换），否则只在中文字符上生效。
	if (s.uiLatin === "cjk" && s.uiFont) {
		r.push(`body, .font-ui { font-family: ${q(s.uiFont)}, ${b.jetbrains}, ui-sans-serif, system-ui, sans-serif !important; }`);
	} else {
		r.push(`body, .font-ui { font-family: ${b.jetbrains}, ${uiCjk}, ui-monospace, SFMono-Regular, monospace; }`);
	}
	// 3) 正文：可选「西文也用所选字体」。
	if (s.proseLatin === "cjk" && s.proseFont) {
		r.push(`:root:root { --font-prose: ${q(s.proseFont)}, ${b.sans3}, ui-sans-serif, system-ui, sans-serif !important; }`);
	}
	// 4) 标题（会话名）：衬线开时 CMU 衬线 + 中文；关时跟随正文。
	if (!document.documentElement.style.getPropertyValue("--font-title")) {
		r.push(`:root:root { --font-title: "lh-cmu", ${titleCjk}, serif !important; }`);
	}
	// 5) 正文排版
	const prose = [];
	if (s.proseLeading) prose.push(`--lh-prose-leading: ${s.proseLeading} !important;`);
	if (prose.length) r.push(`:root:root { ${prose.join(" ")} }`);
	if (s.proseTracking) r.push(`.lh-prose, .lh-input { letter-spacing: ${s.proseTracking}em; }`);
	if (s.autospace) r.push(`.lh-prose, .lh-input, body { text-autospace: normal; }`);
	if (s.trimPunct) r.push(`.lh-prose, body { text-spacing-trim: normal; } .lh-prose { line-break: strict; }`);
	if (s.proseWeight && s.proseWeight !== 400) r.push(`.lh-prose { font-weight: ${s.proseWeight}; }`);
	// 6) 界面适配（只在中文界面下）：小字放大、收紧大写标签的字距、避免中文按钮断行。
	if (zhActive) {
		if (s.smallText) {
			r.push(`html[lang^="zh"] .text-xs, html[lang^="zh"] .text-\\[11px\\], html[lang^="zh"] .text-\\[10px\\] { font-size: ${s.smallText}px; }`);
		}
		r.push(`html[lang^="zh"] :is(.tracking-wide, .tracking-wider, .tracking-widest) { letter-spacing: 0.06em; }
html[lang^="zh"] :is(button, [role="menuitem"], [role="tab"], [role="option"]) { word-break: keep-all; }
html[lang^="zh"] body { font-synthesis-weight: auto; -webkit-font-smoothing: antialiased; }`);
	}
	return r.join("\n");
}
