import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { createLibraryTools } from "../src/agent/tools/library.ts";
import {
	buildArchitectCurriculumBundle,
	createLibraryToolPort,
	findLinkedLearningPathNodes,
	LibraryManager,
} from "../src/server/library/index.ts";

function buildCompressedZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const compressed = deflateRawSync(e.data);
		const crc = crc32(e.data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(e.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, compressed);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(compressed.length, 20);
		cd.writeUInt32LE(e.data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		cds.push(cd, nameBuf);
		offset += local.length + nameBuf.length + compressed.length;
	}
	const cdBuf = Buffer.concat(cds);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("Library Phase 4: E2E 320-Page Multilingual Textbook, Network Drop Retry & Learning Paths", () => {
	it("indexes a 320-page Chinese/biomedical/chemistry textbook, recovers from network drop + retry, and integrates with Learning Paths Companion API v1", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lib-e2e-"));
		try {
			const tinyPng = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			);

			// Generate a realistic 320-page textbook MinerU result (chapters, formulas, tables, chemistry, bio diagrams).
			const mdLines: string[] = [];
			const contentList: Array<Record<string, unknown>> = [];
			for (let p = 0; p < 320; p++) {
				if (p % 32 === 0) {
					const chNo = p / 32 + 1;
					const heading = `第${chNo}章 医学生物化学与有机反应机理（专题 ${chNo}）`;
					mdLines.push(`# ${heading}`, "");
					contentList.push({ type: "text", text: heading, text_level: 1, page_idx: p });
				}
				const text = p === 188
					? "克雷布斯循环（三羧酸循环）与 ATP 合成酶氧化磷酸化：$\\Delta G^{\\circ'} = -30.5\\text{ kJ/mol}$。Diels-Alder [4+2] 环加成反应。"
					: `第 ${p + 1} 页多栏正文：细胞膜磷脂双分子层与酶动力学方程 $v = \\frac{V_{max}[S]}{K_m + [S]}$。`;
				mdLines.push(text, "");
				contentList.push({ type: "text", text, page_idx: p });

				if (p === 188) {
					mdLines.push("![图6-12 线粒体电子传递链与氧化磷酸化](images/etc_diagram.png)", "");
					contentList.push({
						type: "image",
						img_path: "images/etc_diagram.png",
						image_caption: ["图6-12 线粒体电子传递链与氧化磷酸化"],
						page_idx: p,
					});
					contentList.push({
						type: "table",
						img_path: "images/kinetics_table.png",
						table_caption: ["表6-4 常见抑制剂动力学特征对比"],
						table_body: "| 抑制类型 | Km 变化 | Vmax 变化 |\n|---|---|---|\n| 竞争性 | 增大 | 不变 |",
						page_idx: p,
					});
				}
			}

			const zipBytes = buildCompressedZip([
				{ name: "病理学与有机化学综合教材_第9版/full.md", data: Buffer.from(mdLines.join("\n"), "utf8") },
				{ name: "病理学与有机化学综合教材_第9版/vlm_content_list.json", data: Buffer.from(JSON.stringify(contentList), "utf8") },
				{ name: "病理学与有机化学综合教材_第9版/images/etc_diagram.png", data: tinyPng },
				{ name: "病理学与有机化学综合教材_第9版/images/kinetics_table.png", data: tinyPng },
			]);

			const pdfPath = path.join(dir, "病理学与有机化学综合教材_第9版.pdf");
			await fsp.writeFile(pdfPath, Buffer.from("%PDF-1.7 320-page mock textbook"));

			// Simulate a hard network drop on first download attempt, then succeed on retry!
			let downloadAttempts = 0;
			const mockFetch: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/v4/file-urls/batch") && init?.method === "POST") {
					return Response.json({
						code: 0,
						data: { batch_id: "batch-320p", file_urls: ["https://upload.example.test/320p"] },
					});
				}
				if (url === "https://upload.example.test/320p" && init?.method === "PUT") {
					return new Response(null, { status: 200 });
				}
				if (url.includes("/api/v4/extract-results/batch/batch-320p")) {
					return Response.json({
						code: 0,
						data: { extract_result: [{ state: "done", full_zip_url: "https://cdn.example.test/320p.zip" }] },
					});
				}
				if (url === "https://cdn.example.test/320p.zip") {
					downloadAttempts++;
					if (downloadAttempts === 1) {
						throw new Error("ECONNRESET simulated network drop");
					}
					return new Response(new Uint8Array(zipBytes), {
						status: 200,
						headers: { "content-type": "application/zip", "content-length": String(zipBytes.length) },
					});
				}
				return new Response("not found", { status: 404 });
			};

			const mgr = new LibraryManager({
				rootDir: path.join(dir, "library"),
				fetcher: mockFetch,
				getAuth: () => ({ token: "tok-e2e" }),
				pollIntervalMs: 5,
				minFreeReserveBytes: 0,
			});

			try {
				const { document } = await mgr.importFileFromPath({ sourcePath: pdfPath });
				const { job } = await mgr.enqueueParse({
					docId: document.id,
					options: { provider: "mineru-cloud", modelVersion: "vlm", enableFormula: true, enableTable: true },
					userConsented: true,
				});

				// First attempt fails due to simulated network drop during ZIP download
				const failedJob = await mgr.waitForJob(job.id);
				assert.equal(failedJob.state, "failed");
				assert.ok(failedJob.remoteZipUrl, "Job must preserve remoteZipUrl for fast retry");

				// Retry resumes directly from download without re-uploading!
				mgr.retryJob(job.id);
				const doneJob = await mgr.waitForJob(job.id);
				assert.equal(doneJob.state, "completed", `Retry failed: ${doneJob.error}`);

				const updated = mgr.store.getDocument(document.id)!;
				assert.equal(updated.pageCount, 320);
				assert.equal(mgr.store.listChapters(document.id).length, 10);

				// Agent on-demand retrieval on 320-page textbook
				const tools = createLibraryTools(createLibraryToolPort(mgr), { input: ["text", "image"] });
				const searchRes = await tools.search_document!.execute("s1", { query: "克雷布斯循环", docId: document.id });
				const hits = (JSON.parse((searchRes.content[0] as { text: string }).text) as { hits: Array<{ pageNo: number }> }).hits;
				assert.equal(hits.length, 1);
				assert.equal(hits[0]!.pageNo, 189); // 0-based 188 -> 1-based page 189

				// Learning Paths Companion API v1 read-only cross-link check
				const fakeDataDir = path.join(dir, "data");
				const lpPathsDir = path.join(fakeDataDir, "plugins", "learning-path", "data", "paths");
				await fsp.mkdir(lpPathsDir, { recursive: true });
				await fsp.writeFile(
					path.join(lpPathsDir, "path-biochem.json"),
					JSON.stringify({
						schemaVersion: 1,
						id: "path-biochem",
						title: "医学生物化学主线",
						nodes: [
							{
								id: "node-etc",
								title: "氧化磷酸化与电子传递链",
								type: "concept",
								progression: "in_progress",
								sourceAnchor: {
									reference: `${updated.title} (${updated.id})`,
									chapter: "第6章",
									pages: "189",
								},
							},
						],
					}),
				);

				const links = findLinkedLearningPathNodes(updated, fakeDataDir);
				assert.equal(links.pluginInstalled, true);
				assert.equal(links.linkedNodes.length, 1);
				assert.equal(links.linkedNodes[0]!.nodeTitle, "氧化磷酸化与电子传递链");

				const bundle = buildArchitectCurriculumBundle(mgr, updated.id);
				assert.ok(bundle.includes(`lh-doc://${updated.id}`));
				assert.ok(bundle.includes("图6-12 线粒体电子传递链与氧化磷酸化"));
				assert.ok(bundle.includes("PDF P.189"));
			} finally {
				mgr.close();
			}
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
