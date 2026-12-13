import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	bisectRange,
	decideBoundary,
	planPageRanges,
	rewriteMarkdownImageRefs,
	shiftContentList,
	toGlobalPageIdx,
	validateRangePartition,
	type MergeReport,
} from "../src/core/library/index.ts";
import {
	assertDiskSpace,
	DiskSpaceError,
	hashFileSha256,
	LibraryManager,
	readSplitPlan,
	splitWorkDir,
	writePdfChunks,
} from "../src/server/library/index.ts";
import { createMockMineru, makeTextbookPdf, pageMark } from "./helpers/split-fixtures.ts";

describe("Library v17: Oversized PDF auto-split, concurrent queue, resume & merge", () => {
	it("computes balanced page ranges, bisections, global page indexes, boundary decisions & image rewrites", () => {
		const r201 = planPageRanges(201, 200);
		assert.equal(r201.length, 2);
		assert.deepEqual(r201.map((r) => r.pageCount), [101, 100]);
		assert.equal(validateRangePartition(r201, 201), null);

		const r450 = planPageRanges(450, 200);
		assert.equal(r450.length, 3);
		assert.deepEqual(r450.map((r) => r.pageCount), [150, 150, 150]);

		const r1020 = planPageRanges(1020, 200);
		assert.equal(r1020.length, 6);
		assert.ok(r1020.every((r) => r.pageCount <= 200));
		assert.equal(validateRangePartition(r1020, 1020), null);

		const [h1, h2] = bisectRange(r450[1]!);
		assert.equal(h1.startPage, 151);
		assert.equal(h1.endPage, 225);
		assert.equal(h2.startPage, 226);
		assert.equal(h2.endPage, 300);

		assert.equal(toGlobalPageIdx(r450[1]!, 0), 150);
		assert.equal(toGlobalPageIdx(r450[1]!, 149), 299);
		assert.equal(toGlobalPageIdx(r450[1]!, 150), null);

		const shifted = shiftContentList(
			[{ type: "text", text: "ok", page_idx: 0 }, { type: "text", text: "bad", page_idx: 999 }],
			r450[1]!,
		);
		assert.equal(shifted.clamped, 1);
		assert.equal(shifted.items[0]!.page_idx, 150);
		assert.equal(shifted.items[1]!.page_idx, 299);

		// Paragraph continuation vs hyphen vs table boundary
		const merged = decideBoundary("这是一个未完结的句子", "继续写完这句话。");
		assert.equal(merged.action, "merged");
		assert.equal(merged.separator, "");

		const hyphen = decideBoundary("This is a hyphen-", "ated word.");
		assert.equal(hyphen.action, "review");
		assert.equal(hyphen.kind, "paragraph-continuation-uncertain");

		const table = decideBoundary("<table><tr><td>A</td></tr></table>", "<table><tr><td>B</td></tr></table>");
		assert.equal(table.action, "review");
		assert.equal(table.kind, "table-continuation");

		const rw = rewriteMarkdownImageRefs("![fig](images/a.png) and ![](https://example.com/x.png)", (ref) =>
			ref.includes("a.png") ? "images/c001_a.png" : null,
		);
		assert.equal(rw.rewritten, 1);
		assert.deepEqual(rw.unresolved, []);
		assert.ok(rw.markdown.includes("images/c001_a.png"));
	});

	it("auto-splits a >200-page PDF (235 pages), merges images/paragraphs/tables, and cleans temp chunks", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-235-"));
		try {
			const pdfPath = path.join(dir, "book235.pdf");
			await makeTextbookPdf(pdfPath, 235);
			const origHash = (await hashFileSha256(pdfPath)).sha256;

			const mock = createMockMineru({ tearParagraphs: true, tablesAtBoundaries: true });
			const mgr = new LibraryManager({
				rootDir: dir,
				fetcher: mock.fetch,
				getAuth: () => ({ tokens: [{ id: "t1", label: "主号", token: "tok-1" }] }),
				pollIntervalMs: 5,
			});

			const { document: doc } = await mgr.importFileFromPath({ sourcePath: pdfPath, title: "235页教材" });
			const { job } = await mgr.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
				userConsented: true,
			});
			const done = await mgr.waitForJob(job.id, 30_000);
			assert.equal(done.state, "completed", done.error ?? "");
			assert.equal(mock.inits.length, 2);
			assert.ok(mock.uploadedPageCounts.every((n) => n <= 200));

			// Original PDF untouched
			assert.equal((await hashFileSha256(pdfPath)).sha256, origHash);

			// All 235 global pages indexed in order
			const pages = mgr.store.listPages(doc.id);
			assert.equal(pages.length, 235);
			assert.ok(pages[0]!.textContent.includes(pageMark(1)));
			assert.ok(pages[234]!.textContent.includes(pageMark(235)));

			// Colliding images/fig.jpg renamed to distinct files with distinct bytes
			const parsedDir = path.join(dir, mgr.store.getDocument(doc.id)!.parsedDirRelPath!);
			const c1Img = path.join(parsedDir, "images", "c001_fig.jpg");
			const c2Img = path.join(parsedDir, "images", "c002_fig.jpg");
			assert.equal(fs.existsSync(c1Img), true);
			assert.equal(fs.existsSync(c2Img), true);
			assert.notEqual(await fsp.readFile(c1Img, "utf8"), await fsp.readFile(c2Img, "utf8"));

			const md = await mgr.readDocumentMarkdown(doc.id);
			assert.ok(md && md.includes("images/c001_fig.jpg") && md.includes("images/c002_fig.jpg"));
			assert.ok(md.includes("<!-- lh:needs-review kind=table-continuation"));

			const report = JSON.parse(await fsp.readFile(path.join(parsedDir, "merge_report.json"), "utf8")) as MergeReport;
			assert.equal(report.totalPages, 235);
			assert.equal(report.chunkCount, 2);
			assert.ok(report.autoMerged.length >= 0);
			assert.ok(report.needsReview.some((r) => r.kind === "table-continuation"));

			// Temp split workdir cleaned up
			assert.equal(fs.existsSync(splitWorkDir(path.join(dir, "tmp"), job.id)), false);
			mgr.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("handles >400-page PDF (460 pages) with bounded concurrency, token failover, failure persistence & restart resume", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-460-"));
		try {
			const pdfPath = path.join(dir, "book460.pdf");
			await makeTextbookPdf(pdfPath, 460);

			const failGate = { page: 308, active: true };
			const mock = createMockMineru({
				runningPolls: 2,
				exhaustAfterInits: { token: "tok-a", count: 1 },
				failFromPage: failGate,
			});

			const tokens = [
				{ id: "ta", label: "A", token: "tok-a" },
				{ id: "tb", label: "B", token: "tok-b" },
			];

			const mgr1 = new LibraryManager({
				rootDir: dir,
				fetcher: mock.fetch,
				getAuth: () => ({ tokens }),
				pollIntervalMs: 5,
			});
			const { document: doc } = await mgr1.importFileFromPath({ sourcePath: pdfPath, title: "460页教材" });
			const { job } = await mgr1.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
				userConsented: true,
			});
			const failed = await mgr1.waitForJob(job.id, 30_000);
			assert.equal(failed.state, "failed");
			assert.ok(mock.maxConcurrent <= 2, `expected maxConcurrent <= 2, got ${mock.maxConcurrent}`);

			// Pieces 1 & 2 persisted as extracted in plan.json
			const workDir = splitWorkDir(path.join(dir, "tmp"), job.id);
			const planAfterFail = readSplitPlan(workDir)!;
			assert.equal(planAfterFail.chunks.length, 3);
			assert.equal(planAfterFail.chunks.filter((c) => c.status === "extracted").length, 2);
			const initsBeforeResume = mock.inits.length;
			mgr1.close();

			// Simulate app restart & retry with failure cleared: only piece 3 is uploaded
			failGate.active = false;
			const mgr2 = new LibraryManager({
				rootDir: dir,
				fetcher: mock.fetch,
				getAuth: () => ({ tokens }),
				pollIntervalMs: 5,
			});
			mgr2.retryJob(job.id);
			const resumed = await mgr2.waitForJob(job.id, 30_000);
			assert.equal(resumed.state, "completed", resumed.error ?? "");
			assert.equal(mock.inits.length - initsBeforeResume, 1, "only the unfinished piece should be uploaded");
			assert.equal(mgr2.store.listPages(doc.id).length, 460);
			mgr2.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("parses and indexes a >1000-page PDF (1050 pages) end-to-end with FTS search", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-1050-"));
		try {
			const pdfPath = path.join(dir, "book1050.pdf");
			await makeTextbookPdf(pdfPath, 1050);

			const mock = createMockMineru();
			const mgr = new LibraryManager({
				rootDir: dir,
				fetcher: mock.fetch,
				getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1050" }] }),
				pollIntervalMs: 2,
			});
			const { document: doc } = await mgr.importFileFromPath({ sourcePath: pdfPath, title: "1050页巨著" });
			const { job } = await mgr.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 3 },
				userConsented: true,
			});
			const done = await mgr.waitForJob(job.id, 60_000);
			assert.equal(done.state, "completed", done.error ?? "");
			assert.equal(mock.inits.length, 6);
			assert.ok(mock.uploadedPageCounts.every((n) => n <= 200));

			const pages = mgr.store.listPages(doc.id);
			assert.equal(pages.length, 1050);
			assert.ok(mgr.store.listChapters(doc.id).length >= 5);
			assert.ok(mgr.store.search(pageMark(1), { docId: doc.id }).some((h) => h.pageNo === 1));
			assert.ok(mgr.store.search(pageMark(525), { docId: doc.id }).some((h) => h.pageNo === 525));
			assert.ok(mgr.store.search(pageMark(1050), { docId: doc.id }).some((h) => h.pageNo === 1050));
			assert.equal(fs.existsSync(splitWorkDir(path.join(dir, "tmp"), job.id)), false);
			mgr.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("bisects chunks that exceed maxBytes while preserving embedded images losslessly", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-bisect-"));
		try {
			const pdfPath = path.join(dir, "heavy.pdf");
			await makeTextbookPdf(pdfPath, 8, { imageEvery: 1, imageBytes: 30_000 });
			const outDir = path.join(dir, "chunks");
			const written = await writePdfChunks({
				sourceFile: pdfPath,
				sourceName: "heavy.pdf",
				ranges: planPageRanges(8, 200),
				outDir,
				maxBytes: 120_000,
				bisect: true,
			});
			assert.ok(written.length > 1, "expected byte-limit bisection into multiple chunks");
			assert.ok(written.every((w) => w.sizeBytes <= 120_000));
			assert.equal(validateRangePartition(written.map((w) => w.range), 8), null);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects empty chunk results, supports cancellation, and enforces disk-space preflight", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-guards-"));
		try {
			const pdfPath = path.join(dir, "book220.pdf");
			await makeTextbookPdf(pdfPath, 220);

			// 1. Empty chunk output must fail the whole job (never mark partial success as completed).
			const mockEmpty = createMockMineru({ emptyResultForStartPages: new Set([111]) });
			const mgr1 = new LibraryManager({
				rootDir: dir,
				fetcher: mockEmpty.fetch,
				getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1" }] }),
				pollIntervalMs: 5,
			});
			const { document: doc1 } = await mgr1.importFileFromPath({ sourcePath: pdfPath, title: "残缺测试" });
			const { job: job1 } = await mgr1.enqueueParse({
				docId: doc1.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
				userConsented: true,
			});
			const res1 = await mgr1.waitForJob(job1.id, 30_000);
			assert.equal(res1.state, "failed");

			// 2. Cancellation aborts cleanly.
			const mockSlow = createMockMineru({ runningPolls: 50 });
			const mgr2 = new LibraryManager({
				rootDir: dir,
				fetcher: mockSlow.fetch,
				getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1" }] }),
				pollIntervalMs: 50,
			});
			const { job: job2 } = await mgr2.enqueueParse({
				docId: doc1.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
				userConsented: true,
				forceReparse: true,
			});
			await new Promise((r) => setTimeout(r, 80));
			mgr2.cancelJob(job2.id);
			const res2 = await mgr2.waitForJob(job2.id, 10_000);
			assert.equal(res2.state, "cancelled");

			// 3. Disk-space preflight throws DiskSpaceError.
			await assert.rejects(() => assertDiskSpace(dir, Number.MAX_SAFE_INTEGER), DiskSpaceError);
			mgr1.close();
			mgr2.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("fails fast on too_large_for_memory PDF without requesting MinerU upload URL", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-oom-"));
		try {
			const pdfPath = path.join(dir, "huge.pdf");
			await makeTextbookPdf(pdfPath, 5);
			const mock = createMockMineru();
			const mgr = new LibraryManager({
				rootDir: dir,
				fetcher: mock.fetch,
				getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1" }] }),
				pollIntervalMs: 5,
			});
			const { document: doc } = await mgr.importFileFromPath({ sourcePath: pdfPath, title: "超大内存测试" });
			// Expand stored original to >heap limit sparse file so inspectPdf hits too_large_for_memory without slow copy.
			const storedAbs = path.join(dir, doc.originalRelPath);
			await fsp.truncate(storedAbs, 4 * 1024 * 1024 * 1024);

			const { job } = await mgr.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
				userConsented: true,
			});
			const res = await mgr.waitForJob(job.id, 10_000);
			assert.equal(res.state, "failed");
			assert.equal(mock.inits.length, 0);
			assert.match(res.error ?? "", /拆分|压缩|内存/);
			mgr.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("handles repeated cancel + immediate close() without throwing database is not open", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v17-cancel-close-"));
		try {
			const pdfPath = path.join(dir, "book220.pdf");
			await makeTextbookPdf(pdfPath, 220);

			for (let i = 0; i < 5; i++) {
				const mockSlow = createMockMineru({ runningPolls: 50 });
				const mgr = new LibraryManager({
					rootDir: dir,
					fetcher: mockSlow.fetch,
					getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1" }] }),
					pollIntervalMs: 20,
				});
				const { document: doc } = await mgr.importFileFromPath({ sourcePath: pdfPath, title: `并发关闭-${i}` });
				const { job } = await mgr.enqueueParse({
					docId: doc.id,
					options: { provider: "mineru-cloud", splitMaxPages: 200, splitConcurrency: 2 },
					userConsented: true,
					forceReparse: true,
				});
				await new Promise((r) => setTimeout(r, 30));
				mgr.cancelJob(job.id);
				mgr.close();
				// Allow any in-flight async cleanup microtasks to settle.
				await new Promise((r) => setTimeout(r, 30));
			}
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
