import { crc32, deflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { openPdfBytes } from "../../src/agent/subagents/pdf-ops.ts";

export const pageMark = (n: number) => `PAGE-${String(n).padStart(4, "0")}`;

/** Synthetic textbook: every page carries a unique, extractable marker; optional incompressible image per page. */
export async function makeTextbookPdf(file: string, pages: number, opts?: { imageEvery?: number; imageBytes?: number }): Promise<{ imageBytes?: Uint8Array }> {
	const doc = await PDFDocument.create();
	const font = await doc.embedFont(StandardFonts.Helvetica);
	let embedded: Awaited<ReturnType<PDFDocument["embedPng"]>> | undefined;
	let rawPng: Uint8Array | undefined;
	if (opts?.imageEvery) {
		// Deterministic noisy RGB image: Flate cannot shrink it, so size is predictable and any re-encoding would be visible.
		const side = Math.max(8, Math.floor(Math.sqrt((opts.imageBytes ?? 20_000) / 3)));
		const pixels = randomBytes(side * side * 3);
		const { PNG } = await pngWriter();
		rawPng = PNG(side, side, pixels);
		embedded = await doc.embedPng(rawPng);
	}
	for (let i = 1; i <= pages; i++) {
		const page = doc.addPage([300, 400]);
		page.drawText(pageMark(i), { x: 30, y: 350, size: 18, font });
		if (opts?.imageEvery && (opts.imageEvery === 1 || i % opts.imageEvery === 1)) {
			const side = Math.max(8, Math.floor(Math.sqrt((opts.imageBytes ?? 20_000) / 3)));
			const { PNG } = await pngWriter();
			const perPageImg = await doc.embedPng(PNG(side, side, randomBytes(side * side * 3)));
			page.drawImage(perPageImg, { x: 30, y: 200, width: 100, height: 100 });
		} else if (embedded && i % (opts!.imageEvery!) === 1) {
			page.drawImage(embedded, { x: 30, y: 200, width: 100, height: 100 });
		}
	}
	await fsp.writeFile(file, await doc.save({ useObjectStreams: false }));
	return { imageBytes: rawPng };
}

/** Minimal PNG writer (RGB, no filter) — avoids a native image dependency in tests. */
async function pngWriter() {
	const { deflateSync } = await import("node:zlib");
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
		return Buffer.concat([len, body, crc]);
	};
	return {
		PNG(w: number, h: number, rgb: Buffer): Uint8Array {
			const ihdr = Buffer.alloc(13);
			ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
			const raw = Buffer.alloc((w * 3 + 1) * h);
			for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
			return new Uint8Array(Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
			]));
		},
	};
}

export function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const compressed = deflateRawSync(e.data);
		const crc = crc32(e.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, compressed);
		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(compressed.length, 20); cd.writeUInt32LE(e.data.length, 24); cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
		cds.push(cd, nameBuf);
		offset += local.length + nameBuf.length + compressed.length;
	}
	const cdBuf = Buffer.concat(cds);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

async function pageMarks(bytes: Buffer): Promise<string[]> {
	const { doc, task } = await openPdfBytes(new Uint8Array(bytes));
	try {
		const marks: string[] = [];
		for (let p = 1; p <= doc.numPages; p++) {
			const tc = await (await doc.getPage(p)).getTextContent();
			marks.push(tc.items.map((it) => ("str" in it ? it.str : "")).join("").trim());
		}
		return marks;
	} finally {
		await task.destroy();
	}
}

export interface MockOptions {
	/** Tokens that return a daily-quota error for every init. */
	exhaustedTokens?: Set<string>;
	/** Return a quota error for `token` after this many successful inits. */
	exhaustAfterInits?: { token: string; count: number };
	/** Fail (HTTP 500) every init whose chunk starts at/after this global page while true. */
	failFromPage?: { page: number; active: boolean };
	/** Pieces whose first page equals one of these come back with empty results. */
	emptyResultForStartPages?: Set<number>;
	/** End each piece with an unfinished sentence and start the next with its continuation. */
	tearParagraphs?: boolean;
	/** End each piece with a table and start the next with a table. */
	tablesAtBoundaries?: boolean;
	/** Extra polls returning "running" before done, so pieces overlap in time. */
	runningPolls?: number;
	/** Page numbers (global marks) whose chunk-local page_idx is omitted from the content list. */
	dropPages?: Set<number>;
}

export interface MockServer {
	fetch: typeof fetch;
	inits: Array<{ token: string; name: string; batchId: string; pages: number; firstMark: string }>;
	uploadedPageCounts: number[];
	maxConcurrent: number;
	zipDownloads: number;
	polls: number;
}

/** In-memory MinerU v4 enforcing the real 200-page limit on whatever bytes it receives. */
export function createMockMineru(opts: MockOptions = {}): MockServer {
	const batches = new Map<string, { bytes?: Buffer; name: string; token: string; error?: string; pollsLeft: number; inflight: boolean }>();
	let seq = 0;
	let concurrent = 0;
	const state: MockServer = { fetch: undefined as unknown as typeof fetch, inits: [], uploadedPageCounts: [], maxConcurrent: 0, zipDownloads: 0, polls: 0 };
	const initCountByToken = new Map<string, number>();

	state.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const token = (headers["Authorization"] ?? "").replace(/^Bearer\s+/i, "");

		if (url.endsWith("/api/v4/file-urls/batch")) {
			const body = JSON.parse(String(init!.body)) as { files: Array<{ name: string }> };
			const n = (initCountByToken.get(token) ?? 0) + 1;
			if (opts.exhaustedTokens?.has(token) || (opts.exhaustAfterInits && opts.exhaustAfterInits.token === token && n > opts.exhaustAfterInits.count)) {
				return Response.json({ code: -60018, msg: "每日解析任务数量已达上限，明日再来" });
			}
			const name = body.files[0]!.name;
			const m = /\.p(\d+)-(\d+)\.pdf$/.exec(name);
			if (opts.failFromPage?.active && m && Number(m[1]) >= opts.failFromPage.page) {
				return new Response("upstream exploded", { status: 500 });
			}
			initCountByToken.set(token, n);
			const batchId = `batch-${++seq}`;
			batches.set(batchId, { name, token, pollsLeft: opts.runningPolls ?? 0, inflight: false });
			state.inits.push({ token, name, batchId, pages: 0, firstMark: "" });
			return Response.json({ code: 0, data: { batch_id: batchId, file_urls: [`https://upload.test/${batchId}`] } });
		}

		if (url.startsWith("https://upload.test/")) {
			const batchId = url.split("/").pop()!;
			const b = batches.get(batchId)!;
			const bytes = Buffer.from(await new Response(init!.body as BodyInit).arrayBuffer());
			b.bytes = bytes;
			const { PDFDocument: Doc } = await import("pdf-lib");
			const pages = (await Doc.load(bytes)).getPageCount();
			state.uploadedPageCounts.push(pages);
			const rec = state.inits.find((i) => i.batchId === batchId)!;
			rec.pages = pages;
			if (pages > 200) b.error = "number of pages exceeds limit (200 pages), please split the file and try again.";
			concurrent++;
			b.inflight = true;
			state.maxConcurrent = Math.max(state.maxConcurrent, concurrent);
			return new Response(null, { status: 200 });
		}

		const pollMatch = /\/api\/v4\/extract-results\/batch\/([^/?]+)/.exec(url);
		if (pollMatch) {
			state.polls++;
			const b = batches.get(pollMatch[1]!)!;
			if (b.error) {
				if (b.inflight) { concurrent--; b.inflight = false; }
				return Response.json({ code: 0, data: { extract_result: [{ state: "failed", err_msg: b.error }] } });
			}
			if (b.pollsLeft > 0) {
				b.pollsLeft--;
				return Response.json({ code: 0, data: { extract_result: [{ state: "running", extract_progress: { extracted_pages: 5, total_pages: 100 } }] } });
			}
			return Response.json({ code: 0, data: { extract_result: [{ state: "done", full_zip_url: `https://cdn.test/${pollMatch[1]}.zip` }] } });
		}

		const zipMatch = /^https:\/\/cdn\.test\/([^/]+)\.zip$/.exec(url);
		if (zipMatch) {
			state.zipDownloads++;
			const b = batches.get(zipMatch[1]!)!;
			if (b.inflight) { concurrent--; b.inflight = false; }
			const marks = await pageMarks(b.bytes!);
			const rec = state.inits.find((i) => i.batchId === zipMatch[1])!;
			rec.firstMark = marks[0] ?? "";
			const firstGlobal = Number(/PAGE-(\d+)/.exec(marks[0] ?? "")?.[1] ?? 1);
			const md: string[] = [];
			const items: Array<Record<string, unknown>> = [];
			const emptyResult = opts.emptyResultForStartPages?.has(firstGlobal);
			marks.forEach((mark, local) => {
				const g = Number(/PAGE-(\d+)/.exec(mark)![1]);
				if (opts.dropPages?.has(g)) return;
				if (g % 250 === 1) {
					const h = `第 ${Math.ceil(g / 250)} 章 起于 ${mark}`;
					md.push(`# ${h}`);
					items.push({ type: "text", text: h, text_level: 1, page_idx: local });
				}
				let text = `${mark} 的正文内容。`;
				if (opts.tearParagraphs) {
					if (local === marks.length - 1) text = `${mark} 这句话还没有写完`;
					else if (local === 0 && g !== 1) text = `接着上一页继续的内容，${mark}。`;
				}
				if (opts.tablesAtBoundaries && local === 0 && g !== 1) {
					const t = `<table><tr><td>${mark}</td></tr></table>`;
					md.push(t);
					items.push({ type: "table", table_body: t, img_path: "images/fig.jpg", page_idx: local });
				}
				md.push(text);
				items.push({ type: "text", text, page_idx: local });
				if (opts.tablesAtBoundaries && local === marks.length - 1) {
					const t = `<table><tr><td>${mark}</td></tr></table>`;
					md.push(t);
					items.push({ type: "table", table_body: t, img_path: "images/fig.jpg", page_idx: local });
				}
				if (local === 0) {
					// Every piece uses the SAME file name with different bytes → merge must not collide.
					md.push(`![图 ${mark}](images/fig.jpg)`);
					items.push({ type: "image", img_path: "images/fig.jpg", image_caption: [`图 ${mark}`], page_idx: local });
				}
			});
			const dir = `${zipMatch[1]}`;
			const entries = emptyResult
				? [{ name: `${dir}/full.md`, data: Buffer.from("", "utf8") }, { name: `${dir}/${dir}_content_list.json`, data: Buffer.from("[]", "utf8") }]
				: [
					{ name: `${dir}/full.md`, data: Buffer.from(md.join("\n\n"), "utf8") },
					{ name: `${dir}/${dir}_content_list.json`, data: Buffer.from(JSON.stringify(items), "utf8") },
					{ name: `${dir}/images/fig.jpg`, data: Buffer.from(`JPEG-BYTES-OF-${zipMatch[1]}-${marks[0]}`, "utf8") },
				];
			return new Response(new Uint8Array(buildZip(entries)), { status: 200 });
		}
		return new Response("404", { status: 404 });
	};
	return state;
}
