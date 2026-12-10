import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	findChapterIndexForPage,
	matchLearningPathAnchorToChapter,
	normalizeLearningPathProgression,
	parseLearningPathPages,
	type LibraryChapter,
} from "../src/core/index.ts";
import {
	cleanupLibraryTemp,
	clearDocumentParsedCache,
	computeLibraryStorage,
	findLinkedLearningPathNodes,
	LibraryManager,
	removeDocumentOriginal,
	renderLibraryPdfPage,
	StorageConflictError,
} from "../src/server/library/index.ts";

function makeMinimalPdf(): Buffer {
	const header = "%PDF-1.4\n";
	const obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
	const obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
	const obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n";
	const body = header + obj1 + obj2 + obj3;
	const off1 = header.length;
	const off2 = off1 + obj1.length;
	const off3 = off2 + obj2.length;
	const xrefOff = body.length;
	const xref =
		"xref\n0 4\n"
		+ "0000000000 65535 f \n"
		+ `${String(off1).padStart(10, "0")} 00000 n \n`
		+ `${String(off2).padStart(10, "0")} 00000 n \n`
		+ `${String(off3).padStart(10, "0")} 00000 n \n`
		+ `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
	return Buffer.from(body + xref, "utf8");
}

describe("Library v14: core helpers, Learning Paths, storage & page render", () => {
	it("normalizes progression, parses pages, and matches Learning Paths anchors to chapters", () => {
		assert.equal(normalizeLearningPathProgression("completed"), "mastered");
		assert.equal(normalizeLearningPathProgression("in_progress"), "learning");
		assert.equal(normalizeLearningPathProgression("unknown"), "unstarted");

		assert.equal(parseLearningPathPages("12-15"), 12);
		assert.equal(parseLearningPathPages("p.7"), 7);
		assert.equal(parseLearningPathPages("abc"), null);

		const chapters: LibraryChapter[] = [
			{ id: "ch1", docId: "d1", idx: 0, level: 1, title: "第1章 极限与连续", pageStart: 1, pageEnd: 20, charStart: 0, charEnd: 100 },
			{ id: "ch2", docId: "d1", idx: 1, level: 1, title: "第2章 导数与微分", pageStart: 21, pageEnd: 45, charStart: 100, charEnd: 200 },
		];

		assert.equal(matchLearningPathAnchorToChapter({ chapter: "第1章：极限与连续！" }, chapters), "ch1");
		assert.equal(matchLearningPathAnchorToChapter({ pages: "25-30" }, chapters), "ch2");
		assert.equal(matchLearningPathAnchorToChapter({}, chapters), null);
		assert.equal(findChapterIndexForPage(chapters, 25), 1);
		assert.equal(findChapterIndexForPage(chapters, 1), 0);
	});

	it("computes storage, clears parsed cache safely, removes originals safely, and cleans tmp", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lib-v14-"));
		const mgr = new LibraryManager({ rootDir: dir });
		try {
			const srcFile = path.join(dir, "sample.md");
			await fsp.writeFile(srcFile, "# 第一章 绪论\n\n这是测试教材正文。\n", "utf8");
			const { document: doc } = await mgr.importFileFromPath({ sourcePath: srcFile, title: "测试教材", sourceMeta: { origin: "upload" } });

			const { job } = await mgr.enqueueParse({ docId: doc.id, options: { provider: "native" } });
			await mgr.waitForJob(job.id, 15_000);

			const tmpDummy = path.join(dir, "tmp", "stale.bin");
			await fsp.mkdir(path.dirname(tmpDummy), { recursive: true });
			await fsp.writeFile(tmpDummy, Buffer.alloc(512, 1));

			const stats1 = await computeLibraryStorage(mgr);
			assert.ok(stats1.totals.originals > 0);
			assert.ok(stats1.totals.parsed > 0);
			assert.ok(stats1.totals.temp >= 512);

			const freedTemp = await cleanupLibraryTemp(mgr);
			assert.ok(freedTemp >= 512);
			assert.equal(fs.existsSync(tmpDummy), false);

			const freedParsed = await clearDocumentParsedCache(mgr, doc.id);
			assert.ok(freedParsed > 0);
			assert.equal(mgr.store.getDocument(doc.id)?.parseStatus, "unparsed");
			assert.equal(mgr.store.listChapters(doc.id).length, 0);

			await assert.rejects(() => removeDocumentOriginal(mgr, doc.id), StorageConflictError);

			const { job: job2 } = await mgr.enqueueParse({ docId: doc.id, options: { provider: "native" }, forceReparse: true });
			await mgr.waitForJob(job2.id, 15_000);
			assert.equal(mgr.store.getDocument(doc.id)?.parseStatus, "parsed");

			const freedOrig = await removeDocumentOriginal(mgr, doc.id);
			assert.ok(freedOrig > 0);

			const stats2 = await computeLibraryStorage(mgr);
			const item = stats2.documents.find((d) => d.docId === doc.id);
			assert.equal(item?.originalAvailable, false);
			await assert.rejects(() => clearDocumentParsedCache(mgr, doc.id), StorageConflictError);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("augments Learning Paths links with chapterId and progressionState", async () => {
		const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lp-v14-"));
		try {
			const pathsDir = path.join(dataDir, "plugins", "learning-path", "data", "paths");
			await fsp.mkdir(pathsDir, { recursive: true });
			await fsp.writeFile(
				path.join(pathsDir, "math.json"),
				JSON.stringify({
					schemaVersion: 1,
					id: "math-1",
					title: "高等数学",
					nodes: [
						{
							id: "n1",
							title: "极限定义",
							type: "concept",
							progression: "completed",
							sourceAnchor: { reference: "高数教材.pdf", chapter: "第1章 极限" },
						},
					],
				}),
				"utf8",
			);

			const chapters: LibraryChapter[] = [
				{ id: "c1", docId: "d1", idx: 0, level: 1, title: "第1章 极限", pageStart: 1, pageEnd: 10, charStart: 0, charEnd: 50 },
			];
			const summary = findLinkedLearningPathNodes(
				{ id: "d1", title: "高数教材", originalFilename: "高数教材.pdf" },
				dataDir,
				chapters,
			);
			assert.equal(summary.pluginInstalled, true);
			assert.equal(summary.linkedNodes.length, 1);
			assert.equal(summary.linkedNodes[0]?.progressionState, "mastered");
			assert.equal(summary.linkedNodes[0]?.chapterId, "c1");
		} finally {
			await fsp.rm(dataDir, { recursive: true, force: true });
		}
	});

	it("renders and caches a PDF page when canvas is available", async (t) => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-pdf-v14-"));
		const mgr = new LibraryManager({ rootDir: dir });
		try {
			const pdfPath = path.join(dir, "tiny.pdf");
			await fsp.writeFile(pdfPath, makeMinimalPdf());
			const { document: doc } = await mgr.importFileFromPath({ sourcePath: pdfPath, title: "Tiny PDF", sourceMeta: { origin: "upload" } });

			try {
				const r1 = await renderLibraryPdfPage(mgr, doc.id, 1);
				assert.equal(r1.pageCount, 1);
				assert.equal(fs.existsSync(r1.absPath), true);
				const r2 = await renderLibraryPdfPage(mgr, doc.id, 1);
				assert.equal(r2.absPath, r1.absPath);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/canvas|skia|napi/i.test(msg)) {
					t.skip(`Canvas native binding unavailable in test env: ${msg}`);
					return;
				}
				throw err;
			}
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
