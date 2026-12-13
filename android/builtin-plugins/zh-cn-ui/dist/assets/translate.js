// 界面翻译引擎：监听 DOM，按优先级把宿主与插件界面中的英文替换为中文；切回英文时逐一还原。
// 优先级：1) 元素内置 data-zh / 插件自带词典  2) 本地词典 dict.js  3) 模型翻译缓存
// 严格跳过教材正文、聊天内容、代码块与用户输入。

import { EXACT, PATTERNS } from "./dict.js";

const ATTRS = ["placeholder", "data-placeholder", "title", "aria-label", "alt", "aria-description", "aria-placeholder"];
const SKIP_SELECTOR = [
	".lh-prose", ".lh-input", "[data-lhzh-skip]", "[data-library-content]", "[data-chat-content]",
	"[data-streamdown]", ".is-user", ".is-assistant", "[contenteditable]", "textarea", "input",
	"code", "pre", "kbd", "script", "style", "noscript", "template", ".katex", ".cm-editor",
	".mermaid", "[translate='no']",
].join(",");
const FIELD = "input, textarea, [contenteditable]";
const UI_CHROME_SELECTOR = [
	"button", "a", "label", "legend", "option", "optgroup", "summary", "th", "h1", "h2", "h3", "h4",
	"nav", "header", "aside", "dialog", "[role='button']", "[role='menuitem']", "[role='tab']",
	"[role='dialog']", "[role='status']", "[role='alert']", "[data-plugin-chrome-title]",
	"[data-plugin-view-scroll]",
].join(",");

const LOWER = new Map();
for (const k of Object.keys(EXACT)) {
	const l = k.toLowerCase();
	if (!LOWER.has(l)) LOWER.set(l, EXACT[k]);
}

const missLog = new Map();

function norm(s) { return s.replace(/\s+/g, " ").trim(); }

function lookupDict(key, depth) {
	if (!key) return null;
	if (Object.prototype.hasOwnProperty.call(EXACT, key)) return EXACT[key];
	const low = LOWER.get(key.toLowerCase());
	if (low != null && /\s/.test(key)) return low;
	if (depth > 2) return null;
	for (const [re, rep] of PATTERNS) {
		const m = key.match(re);
		if (!m) continue;
		if (typeof rep === "function") {
			const sub = (s) => { const r = lookupDict(norm(s), depth + 1); return r == null ? s : r; };
			const has = (s) => lookupDict(norm(s), depth + 1) != null;
			const r = rep(m, sub, has);
			if (r != null) return r;
		} else {
			return key.replace(re, rep);
		}
	}
	return null;
}

/**
 * Tiered lookup:
 * 1. Plugin-provided locale map (`pluginLocales` + optional `globalThis.__lhPluginI18n`)
 * 2. Built-in local dictionary (`EXACT` + `PATTERNS`)
 * 3. Cached LLM translations (`modelCache`)
 */
export function lookupTiered(rawKey, pluginLocales, modelCache) {
	const key = norm(rawKey);
	if (!key) return null;

	if (pluginLocales) {
		const pHit = pluginLocales.get(key) ?? pluginLocales.get(key.toLowerCase());
		if (pHit != null) return pHit;
	}
	const runtimePluginI18n = typeof globalThis !== "undefined" ? globalThis.__lhPluginI18n : null;
	if (runtimePluginI18n && typeof runtimePluginI18n === "object") {
		const rHit = runtimePluginI18n[key] ?? runtimePluginI18n[key.toLowerCase()];
		if (typeof rHit === "string" && rHit.trim()) return rHit;
	}

	const dictHit = lookupDict(key, 0);
	if (dictHit != null) return dictHit;

	if (modelCache) {
		const mHit = modelCache.get(key);
		if (mHit != null) return mHit;
	}
	return null;
}

/** Filter out URLs, paths, UUIDs, model IDs, code tokens, and already-Chinese text. */
export function isModelTranslatableText(raw) {
	const k = norm(raw || "");
	if (k.length < 2 || k.length > 160) return false;
	if (!/[A-Za-z]{2}/.test(k)) return false;
	const cjkCount = (k.match(/[\u4e00-\u9fff]/g) || []).length;
	const latinCount = (k.match(/[A-Za-z]/g) || []).length;
	if (cjkCount > 0 && cjkCount >= latinCount) return false;
	if (/^(?:https?:\/\/|\/[^\s]*|[A-Za-z]:\\|mailto:)/i.test(k)) return false;
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k)) return false;
	if (/^[0-9a-f]{16,}$/i.test(k)) return false;
	if (/^v?\d+(?:\.\d+){1,3}(?:-[A-Za-z0-9.]+)?$/i.test(k)) return false;
	if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k)) return false;
	if (/^(?:gpt-|claude-|gemini-|o[134]-|deepseek-|qwen-|llama-|mistral-)/i.test(k)) return false;
	if (/^[a-z0-9]+(?:[_.:/-][a-z0-9]+)+$/i.test(k) && !/\s/.test(k)) return false;
	return true;
}

export function getMisses() {
	return [...missLog.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

export class Translator {
	constructor() {
		this.on = false;
		this.texts = new Map();
		this.attrs = new Map();
		this.pluginLocales = new Map();
		this.modelCache = new Map();
		this.onMiss = null;
		this.pendingMutations = [];
		this.rafId = 0;
		this.observer = new MutationObserver((records) => this.onMutations(records));
		this.titleOrig = null;
		this.titleApplied = null;
	}

	setPluginLocales(mapObj) {
		this.pluginLocales.clear();
		if (mapObj && typeof mapObj === "object") {
			for (const [k, v] of Object.entries(mapObj)) {
				if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
					this.pluginLocales.set(norm(k), v.trim());
					const low = norm(k).toLowerCase();
					if (!this.pluginLocales.has(low)) this.pluginLocales.set(low, v.trim());
				}
			}
		}
	}

	mergeModelCache(mapObj) {
		if (mapObj && typeof mapObj === "object") {
			for (const [k, v] of Object.entries(mapObj)) {
				if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
					this.modelCache.set(norm(k), v.trim());
				}
			}
		}
	}

	clearModelCache() {
		this.modelCache.clear();
	}

	setOnMiss(cb) {
		this.onMiss = typeof cb === "function" ? cb : null;
	}

	getCounts() {
		return {
			pluginLocales: this.pluginLocales.size,
			modelCache: this.modelCache.size,
			misses: missLog.size,
		};
	}

	rescan() {
		if (!this.on || typeof document === "undefined" || !document.body) return;
		this.walk(document.body);
		this.translateTitle();
	}

	start() {
		if (this.on) return;
		this.on = true;
		this.prevLang = document.documentElement.getAttribute("lang");
		document.documentElement.setAttribute("lang", "zh-CN");
		this.walk(document.body);
		this.translateTitle();
		this.observer.observe(document.documentElement, {
			subtree: true, childList: true, characterData: true,
			attributes: true, attributeFilter: ATTRS,
		});
	}

	stop() {
		if (!this.on) return;
		this.on = false;
		this.observer.disconnect();
		if (this.rafId && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(this.rafId);
		}
		this.rafId = 0;
		this.pendingMutations = [];
		for (const [node, rec] of this.texts) if (node.data === rec.applied) node.data = rec.orig;
		for (const [el, map] of this.attrs) for (const [a, rec] of map) if (el.getAttribute(a) === rec.applied) el.setAttribute(a, rec.orig);
		this.texts.clear();
		this.attrs.clear();
		if (this.titleOrig != null && document.title === this.titleApplied) document.title = this.titleOrig;
		this.titleOrig = null;
		this.titleApplied = null;
		document.documentElement.setAttribute("lang", this.prevLang || "en");
	}

	skip(el) {
		return !el || (el.nodeType === 1 && el.closest(SKIP_SELECTOR) != null);
	}

	isUiChromeElement(el) {
		return Boolean(el && el.nodeType === 1 && el.closest(UI_CHROME_SELECTOR) != null);
	}

	translateRaw(raw, el, isAttr = false) {
		if (!raw || !/[A-Za-z]/.test(raw)) return null;
		const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
		const key = norm(m[2]);
		if (!key) return null;

		if (!isAttr && el && el.nodeType === 1) {
			const inlineZh = el.getAttribute("data-zh") || el.getAttribute("data-i18n-zh");
			if (inlineZh && inlineZh.trim() && !/[\u4e00-\u9fff]/.test(key)) {
				return m[1] + inlineZh.trim() + m[3];
			}
		}

		const r = lookupTiered(key, this.pluginLocales, this.modelCache);
		if (r != null) return m[1] + r + m[3];

		if (missLog.size < 3000 && key.length > 1 && key.length < 300 && /[A-Za-z]{2}/.test(key)) {
			missLog.set(key, (missLog.get(key) || 0) + 1);
		}
		if (this.onMiss && (isAttr || this.isUiChromeElement(el)) && isModelTranslatableText(key)) {
			this.onMiss(key);
		}
		return null;
	}

	onMutations(records) {
		for (const r of records) {
			const t = r.target;
			if (t) {
				const el = t.nodeType === 1 ? t : t.parentElement;
				if (el && typeof el.closest === "function" && el.closest("[data-chat-content],[data-library-content],[data-lhzh-skip]")) {
					continue;
				}
			}
			this.pendingMutations.push(r);
		}
		if (this.pendingMutations.length === 0) return;
		if (typeof requestAnimationFrame === "function") {
			if (!this.rafId) {
				this.rafId = requestAnimationFrame(() => {
					this.rafId = 0;
					this.flushMutations();
				});
			}
		} else {
			this.flushMutations();
		}
	}

	flushMutations() {
		if (this.pendingMutations.length === 0) return;
		const records = this.pendingMutations;
		this.pendingMutations = [];
		const parents = new Set();
		for (const r of records) {
			if (r.type === "characterData") {
				const p = r.target.parentElement;
				if (p && !this.skip(p)) parents.add(p);
			} else if (r.type === "childList") {
				if (r.target.nodeName === "TITLE") { this.translateTitle(); continue; }
				for (const n of r.addedNodes) {
					if (n.nodeType === 3) { const p = n.parentElement; if (p && !this.skip(p)) parents.add(p); }
					else if (n.nodeType === 1 && n.isConnected && !this.skip(n)) this.walk(n);
				}
				if (r.removedNodes.length && r.target.nodeType === 1 && !this.skip(r.target)) parents.add(r.target);
			} else if (r.type === "attributes") {
				const el = r.target;
				if (el.matches(FIELD) || !this.skip(el)) this.doAttr(el, r.attributeName);
			}
		}
		for (const p of parents) this.doElement(p);
		this.gc();
	}

	gc() {
		if (++this.tick % 200 !== 0) return;
		for (const n of this.texts.keys()) if (!n.isConnected) this.texts.delete(n);
		for (const e of this.attrs.keys()) if (!e.isConnected) this.attrs.delete(e);
	}

	walk(root) {
		if (!root) return;
		if (root.nodeType === 1 && root.matches(FIELD)) { this.doAttrs(root); return; }
		if (this.skip(root)) return;
		if (root.nodeType === 1) this.doAttrs(root);
		const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
			acceptNode: (n) => {
				if (!n.matches(SKIP_SELECTOR)) return NodeFilter.FILTER_ACCEPT;
				if (n.matches(FIELD)) this.doAttrs(n);
				return NodeFilter.FILTER_REJECT;
			},
		});
		const els = [root];
		for (let n = tw.nextNode(); n; n = tw.nextNode()) els.push(n);
		for (const el of els) {
			if (el !== root) this.doAttrs(el);
			this.doElement(el);
		}
	}

	doElement(el) {
		if (!el.isConnected || el.nodeType !== 1) return;
		let texts = null;
		let onlyText = true;
		for (const c of el.childNodes) {
			if (c.nodeType === 3) (texts || (texts = [])).push(c);
			else if (c.nodeType === 1) onlyText = false;
		}
		if (!texts) return;
		if (onlyText && texts.length > 1) {
			const origs = texts.map((t) => this.origOf(t));
			const joined = this.translateRaw(origs.join(""), el, false);
			if (joined != null) {
				texts.forEach((t, i) => this.setText(t, origs[i], i === 0 ? joined : ""));
				return;
			}
		}
		for (const t of texts) this.doText(t, el);
	}

	origOf(node) {
		const rec = this.texts.get(node);
		return rec && node.data === rec.applied ? rec.orig : node.data;
	}

	setText(node, orig, applied) {
		if (applied === orig) { this.texts.delete(node); return; }
		this.texts.set(node, { orig, applied });
		if (node.data !== applied) node.data = applied;
	}

	doText(node, el) {
		const rec = this.texts.get(node);
		if (rec && node.data === rec.applied) return;
		const orig = node.data;
		const tr = this.translateRaw(orig, el || node.parentElement, false);
		if (tr != null && tr !== orig) this.setText(node, orig, tr);
		else this.texts.delete(node);
	}

	doAttrs(el) {
		if (!el.hasAttributes()) return;
		for (const a of ATTRS) if (el.hasAttribute(a)) this.doAttr(el, a);
	}

	doAttr(el, a) {
		const v = el.getAttribute(a);
		if (v == null) return;
		let map = this.attrs.get(el);
		const rec = map && map.get(a);
		if (rec && v === rec.applied) return;
		const tr = this.translateRaw(v, el, true);
		if (tr != null && tr !== v) {
			if (!map) this.attrs.set(el, (map = new Map()));
			map.set(a, { orig: v, applied: tr });
			el.setAttribute(a, tr);
		} else if (map) {
			map.delete(a);
		}
	}

	translateTitle() {
		const cur = document.title;
		if (cur === this.titleApplied) return;
		const tr = this.translateRaw(cur, document.head, false);
		if (tr != null) { this.titleOrig = cur; this.titleApplied = tr; document.title = tr; }
	}
}
Translator.prototype.tick = 0;
