import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { crc32 } from "node:zlib";
import { createLibraryTools } from "../src/agent/tools/library.ts";
import { createLibraryToolPort, LibraryManager } from "../src/server/library/index.ts";

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const crc = crc32(e.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(e.data.length, 18);
		local.writeUInt32LE(e.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, e.data);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(e.data.length, 20);
		cd.writeUInt32LE(e.data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		cds.push(cd, nameBuf);
		offset += local.length + nameBuf.length + e.data.length;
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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
		.map(c => c.text)
		.join("\n");
}

describe("Library Phase 3: Agent Multimodal Document Tools", () => {
	it("supports list, outline, search, bounded read_section, read_page, multimodal read_figure, privacy-gated parse_document, and get_parse_status", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lib-agent-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "library"), minFreeReserveBytes: 0 });
		try {
			const tinyPng = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			);
			const longChapterBody = "苯环结构与芳香性详细推导。".repeat(120);
			const md = `# 第一章 芳香族化合物\n\n${longChapterBody}\n\n![图1-1 苯环共振式](images/benzene.png)\n\n# 第二章 核磁共振波谱\n\n氢谱化学位移分析。`;
			const contentList = [
				{ type: "text", text: "第一章 芳香族化合物", text_level: 1, page_idx: 0 },
				{ type: "text", text: longChapterBody, page_idx: 0 },
				{ type: "image", img_path: "images/benzene.png", image_caption: ["图1-1 苯环共振式"], page_idx: 0 },
				{ type: "text", text: "第二章 核磁共振波谱", text_level: 1, page_idx: 1 },
				{ type: "text", text: "氢谱化学位移分析 1H-NMR chemical shift.", page_idx: 1 },
			];

			const zipPath = path.join(dir, "organic_chem_mineru.zip");
			await fsp.writeFile(
				zipPath,
				buildZip([
					{ name: "full.md", data: Buffer.from(md, "utf8") },
					{ name: "auto_content_list.json", data: Buffer.from(JSON.stringify(contentList), "utf8") },
					{ name: "images/benzene.png", data: tinyPng },
				]),
			);

			const course = mgr.store.createCourse({ name: "有机化学" });
			const { document } = await mgr.importFileFromPath({
				sourcePath: zipPath,
				courseId: course.id,
				title: "有机化学核心教材",
			});

			const port = createLibraryToolPort(mgr);
			const tools = createLibraryTools(port, { input: ["text", "image"] });

			// 1. parse_document refuses cloud upload without consent
			const refusedRes = await tools.parse_document!.execute("c1", {
				docId: document.id,
				provider: "mineru-cloud",
			});
			const refusedJson = JSON.parse(textOf(refusedRes)) as { status: string };
			assert.equal(refusedJson.status, "consent_required");

			// 2. parse_document succeeds with local mineru-zip (no cloud upload)
			const queuedRes = await tools.parse_document!.execute("c2", {
				docId: document.id,
				provider: "mineru-zip",
			});
			const queuedJson = JSON.parse(textOf(queuedRes)) as { job: { jobId: string } };
			await mgr.waitForJob(queuedJson.job.jobId);

			// 3. get_parse_status
			const statusRes = await tools.get_parse_status!.execute("c3", { jobId: queuedJson.job.jobId });
			const statusJson = JSON.parse(textOf(statusRes)) as { job: { state: string }; document: { pageCount: number } };
			assert.equal(statusJson.job.state, "completed");
			assert.equal(statusJson.document.pageCount, 2);

			// 4. list_documents
			const listRes = await tools.list_documents!.execute("c4", { courseId: course.id });
			const listJson = JSON.parse(textOf(listRes)) as { documents: Array<{ docId: string; title: string }> };
			assert.equal(listJson.documents.length, 1);
			assert.equal(listJson.documents[0]!.title, "有机化学核心教材");

			// 5. get_document_outline
			const outlineRes = await tools.get_document_outline!.execute("c5", { docId: document.id });
			const outlineJson = JSON.parse(textOf(outlineRes)) as {
				chapters: Array<{ chapterId: string; title: string; pageStart: number }>;
				figuresPreview: Array<{ figureId: string; pageNo: number }>;
			};
			assert.equal(outlineJson.chapters.length, 2);
			assert.equal(outlineJson.figuresPreview.length, 1);
			assert.equal(outlineJson.figuresPreview[0]!.pageNo, 1);

			// 6. search_document (Chinese + English)
			const searchRes = await tools.search_document!.execute("c6", { query: "核磁共振", docId: document.id });
			const searchJson = JSON.parse(textOf(searchRes)) as { hits: Array<{ pageNo: number }> };
			assert.equal(searchJson.hits.length, 1);
			assert.equal(searchJson.hits[0]!.pageNo, 2);

			// 7. read_section with maxChars truncation + continuation notice
			const secRes = await tools.read_section!.execute("c7", {
				docId: document.id,
				chapterId: outlineJson.chapters[0]!.chapterId,
				maxChars: 500,
			});
			const secText = textOf(secRes);
			assert.ok(secText.includes("第一章 芳香族化合物"));
			assert.ok(secText.includes("Use") || secText.includes("offset=500"));

			// 8. read_page
			const pageRes = await tools.read_page!.execute("c8", { docId: document.id, pageNo: 1 });
			const pageText = textOf(pageRes);
			assert.ok(pageText.includes("图1-1 苯环共振式"));
			assert.ok(pageText.includes(outlineJson.figuresPreview[0]!.figureId));

			// 9. read_figure returns native multimodal image content part + PDF page linkage
			const figRes = await tools.read_figure!.execute("c9", {
				figureId: outlineJson.figuresPreview[0]!.figureId,
			});
			const imgParts = figRes.content.filter((c) => c.type === "image");
			assert.equal(imgParts.length, 1, "read_figure must attach actual image bytes for vision model");
			assert.ok(textOf(figRes).includes("Original PDF Page 1"));
		} finally {
			mgr.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
