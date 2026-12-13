// 教学计划图的中文修复。
// 宿主画计划图时按英文字母估算每个框的宽度（一个汉字只算半个字宽），只在空格处换行，也不认 <br/>，
// 所以中文标题会溢出方框。这里不动宿主算好的框和连线，只把框里的文字按真实字宽重新换行：
// 中文按字、英文按词折行，<br/> 当换行；行数放不下时逐步缩小字号。

const NODE_SEL = 'g[data-testid^="plan-node-"]';
const WIDE = /[⺀-鿿豈-﫿＀-￯　-〿]/;
const NO_LINE_START = /^[，。、；：？！）》」』】,.;:?!)\]}%]/; // 不放在行首的标点
const PAD_X = 10;
const PAD_Y = 5;
const HOST_CHUNK = 28; // 宿主对没有空格的长串按 28 字硬切

let canvas = null;
function measurer(font) {
	canvas ||= document.createElement("canvas");
	const c = canvas.getContext("2d");
	c.font = font;
	return (s) => c.measureText(s).width;
}

/** 把宿主拆开的行还原成原标题：宿主在空格处断行，或对无空格长串每 28 字硬切。 */
function originalTitle(lines) {
	let out = "";
	for (let i = 0; i < lines.length; i++) {
		if (i > 0) out += [...lines[i - 1]].length === HOST_CHUNK ? "" : " ";
		out += lines[i];
	}
	return out;
}

function tokens(para) {
	return para.trim().match(/[⺀-鿿豈-﫿＀-￯　-〿]|[^\s⺀-鿿豈-﫿＀-￯　-〿]+|\s+/g) || [];
}

/** 按实际宽度折行。 */
function wrap(title, maxW, width) {
	const out = [];
	for (const para of title.replace(/<br\s*\/?>/gi, "\n").split("\n")) {
		let line = "";
		for (const k of tokens(para)) {
			if (/^\s+$/.test(k)) { if (line) line += " "; continue; }
			const next = line + k;
			if (!line || width(next.trimEnd()) <= maxW || NO_LINE_START.test(k)) { line = next; continue; }
			if (width(k) > maxW) {
				// 超长英文词：逐字符切
				for (const ch of k) {
					if (line && width((line + ch).trimEnd()) > maxW) { out.push(line.trimEnd()); line = ""; }
					line += ch;
				}
				continue;
			}
			out.push(line.trimEnd());
			line = k;
		}
		if (line.trim()) out.push(line.trimEnd());
	}
	return out.length ? out : [""];
}

function fixNode(g, force = false) {
	const rect = g.querySelector(":scope > rect");
	const texts = [...g.querySelectorAll(":scope > text")];
	if (!rect || !texts.length) return;
	const current = texts.map((t) => t.textContent);
	// 自己写进去的结果不再处理；宿主重绘（文字变了）才重新排
	const mine = g.dataset.lhzhPlan === current.join("\n");
	if (mine && !force) return;
	const title = mine ? g.dataset.lhzhTitle : originalTitle(current);
	const w = Number(rect.getAttribute("width")) || rect.getBBox().width;
	const h = Number(rect.getAttribute("height")) || rect.getBBox().height;
	const cs = getComputedStyle(texts[0]);
	const base = parseFloat(cs.fontSize) || 11;
	const font = (size) => `${cs.fontStyle} ${cs.fontWeight} ${size}px ${cs.fontFamily}`;

	let size = base;
	let lines;
	let lh;
	for (;;) {
		lh = size * 1.2;
		lines = wrap(title, w - 2 * PAD_X, measurer(font(size)));
		if (lines.length * lh <= h - 2 * PAD_Y || size <= 7) break;
		size -= 0.5;
	}

	const tpl = texts[0];
	for (const t of texts.slice(1)) t.remove();
	const nodes = lines.map((line, i) => {
		const t = i === 0 ? tpl : tpl.cloneNode(false);
		t.textContent = line;
		t.setAttribute("x", String(w / 2));
		t.setAttribute("y", String((h - lines.length * lh) / 2 + lh * (i + 0.78)));
		if (size !== base) t.style.fontSize = `${size}px`; else t.style.removeProperty("font-size");
		return t;
	});
	for (const t of nodes.slice(1)) g.append(t);
	g.dataset.lhzhPlan = lines.join("\n");
	g.dataset.lhzhTitle = title;
}

/** 启动修复，返回停止函数。 */
export function startPlanFix() {
	let queued = false;
	const run = () => {
		queued = false;
		for (const g of document.querySelectorAll(NODE_SEL)) {
			try { fixNode(g); } catch { /* 单个节点失败不影响其他节点 */ }
		}
	};
	const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
	const obs = new MutationObserver((records) => {
		for (const r of records) {
			const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
			if (t && (t.closest?.(NODE_SEL) || t.querySelector?.(NODE_SEL))) { schedule(); return; }
			for (const n of r.addedNodes) if (n.nodeType === 1 && (n.matches(NODE_SEL) || n.querySelector(NODE_SEL))) { schedule(); return; }
		}
	});
	obs.observe(document.body, { subtree: true, childList: true, characterData: true });
	// 字体（如导入的中文字体）加载完后字宽会变，重排一次
	const refit = () => refitPlans();
	document.fonts?.addEventListener?.("loadingdone", refit);
	schedule();
	return () => {
		obs.disconnect();
		document.fonts?.removeEventListener?.("loadingdone", refit);
	};
}

/** 字体设置变了以后重排。 */
export function refitPlans() {
	for (const g of document.querySelectorAll(NODE_SEL)) { try { fixNode(g, true); } catch { /* 忽略 */ } }
}
