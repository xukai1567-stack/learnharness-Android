import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LibraryManager } from "../src/server/library/index.ts";

async function createParsedDocFixture(
	mgr: LibraryManager,
	tmpDir: string,
	opts: {
		filename: string;
		title: string;
		originalContent: string;
		markdownContent: string;
		figureFilename?: string;
	},
) {
	const srcPath = path.join(tmpDir, opts.filename);
	await fsp.writeFile(srcPath, opts.originalContent, "utf8");
	const { document: doc } = await mgr.importFileFromPath({
		sourcePath: srcPath,
		title: opts.title,
	});

	const parsedDirRel = `parsed/${doc.id}/job_fixture`;
	const parsedDirAbs = path.join(mgr.rootDir, parsedDirRel);
	await fsp.mkdir(path.join(parsedDirAbs, "images"), { recursive: true });

	const mdRel = `${parsedDirRel}/full.md`;
	await fsp.writeFile(path.join(mgr.rootDir, mdRel), opts.markdownContent, "utf8");

	const figures = [];
	if (opts.figureFilename) {
		const figRel = `${parsedDirRel}/images/${opts.figureFilename}`;
		await fsp.writeFile(path.join(mgr.rootDir, figRel), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		figures.push({
			id: `fig_${doc.id}_1`,
			docId: doc.id,
			pageNo: 1,
			kind: "image" as const,
			caption: "Figure 1: Cell Membrane",
			relPath: figRel,
			mimeType: "image/png",
			bbox: [10, 20, 200, 300],
		});
	}

	mgr.store.replaceDocumentIndex(doc.id, {
		provider: "mineru-cloud",
		cacheKey: `cache_${doc.id}`,
		parsedDirRelPath: parsedDirRel,
		markdownRelPath: mdRel,
		contentListRelPath: null,
		pageCount: 2,
		chapters: [
			{
				id: `ch_${doc.id}_1`,
				docId: doc.id,
				idx: 0,
				level: 1,
				title: "Chapter 1 Cellular Transport",
				pageStart: 1,
				pageEnd: 2,
				charStart: 0,
				charEnd: opts.markdownContent.length,
			},
		],
		pages: [
			{
				docId: doc.id,
				pageNo: 1,
				textContent: opts.markdownContent,
				mdStart: 0,
				mdEnd: opts.markdownContent.length,
				hasImages: figures.length > 0,
				hasTables: false,
			},
		],
		figures,
	});

	return mgr.store.getDocument(doc.id)!;
}

describe("LibraryManager safe original PDF purge", () => {
	it("rejects unparsed documents and leaves original file untouched", async () => {
		const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-unparsed-"));
		const srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-src-"));
		const mgr = new LibraryManager({ rootDir });
		try {
			const pdfPath = path.join(srcDir, "unparsed-textbook.pdf");
			const payload = "%PDF-1.4\n" + "A".repeat(4096);
			await fsp.writeFile(pdfPath, payload, "utf8");
			const { document: doc } = await mgr.importFileFromPath({
				sourcePath: pdfPath,
				title: "Unparsed Textbook",
			});

			const origAbs = path.join(rootDir, doc.originalRelPath);
			assert.equal(fs.existsSync(origAbs), true);

			const summaryBefore = await mgr.getStorageSummary();
			assert.equal(summaryBefore.parsedOriginalCount, 0);
			assert.equal(summaryBefore.parsedOriginalBytes, 0);

			const res = await mgr.purgeParsedOriginalPdf(doc.id);
			assert.equal(res.purged, false);
			assert.equal(res.freedBytes, 0);
			assert.equal(res.reason, "not_parsed");

			// Original file and DB record must remain completely intact.
			assert.equal(fs.existsSync(origAbs), true);
			const afterDoc = mgr.store.getDocument(doc.id)!;
			assert.equal(afterDoc.parseStatus, "unparsed");
			assert.equal(afterDoc.sizeBytes, Buffer.byteLength(payload, "utf8"));
			assert.equal(afterDoc.sourceMeta.originalPurged, undefined);
		} finally {
			mgr.close();
			await fsp.rm(rootDir, { recursive: true, force: true });
			await fsp.rm(srcDir, { recursive: true, force: true });
		}
	});

	it("purges a single parsed PDF while preserving Markdown, chapters, figures, and FTS5 search", async () => {
		const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-single-"));
		const srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-src-"));
		const mgr = new LibraryManager({ rootDir });
		try {
			const originalBytes = "%PDF-1.4\n" + "X".repeat(8192);
			const markdown = "# Chapter 1 Cellular Transport\n\nPhospholipid bilayer regulates osmosis and active transport.\n";
			const doc = await createParsedDocFixture(mgr, srcDir, {
				filename: "cell-biology.pdf",
				title: "Cell Biology 5th Ed",
				originalContent: originalBytes,
				markdownContent: markdown,
				figureFilename: "fig1.png",
			});

			const expectedSize = Buffer.byteLength(originalBytes, "utf8");
			const origAbs = path.join(rootDir, doc.originalRelPath);
			assert.equal(fs.existsSync(origAbs), true);

			const summaryBefore = await mgr.getStorageSummary();
			assert.equal(summaryBefore.parsedOriginalCount, 1);
			assert.equal(summaryBefore.parsedOriginalBytes, expectedSize);

			const res = await mgr.purgeParsedOriginalPdf(doc.id);
			assert.equal(res.purged, true);
			assert.equal(res.freedBytes, expectedSize);
			assert.equal(fs.existsSync(origAbs), false);

			// Second call is safely idempotent.
			const resAgain = await mgr.purgeParsedOriginalPdf(doc.id);
			assert.equal(resAgain.purged, false);
			assert.equal(resAgain.freedBytes, 0);
			assert.equal(resAgain.reason, "already_purged");

			// Storage summary reflects reclaimed bytes.
			const summaryAfter = await mgr.getStorageSummary();
			assert.equal(summaryAfter.parsedOriginalCount, 0);
			assert.equal(summaryAfter.parsedOriginalBytes, 0);

			// Document metadata updated cleanly without breaking parsed pointers.
			const updated = mgr.store.getDocument(doc.id)!;
			assert.equal(updated.parseStatus, "parsed");
			assert.equal(updated.sizeBytes, 0);
			assert.equal(updated.sourceMeta.originalPurged, true);
			assert.equal(updated.sourceMeta.originalSizeBytes, expectedSize);
			assert.equal(updated.markdownRelPath, doc.markdownRelPath);
			assert.equal(updated.parsedDirRelPath, doc.parsedDirRelPath);

			// Markdown, chapters, figures, and FTS5 search remain 100% readable.
			const mdRead = await mgr.readDocumentMarkdown(doc.id);
			assert.equal(mdRead, markdown);

			const chapters = mgr.store.listChapters(doc.id);
			assert.equal(chapters.length, 1);
			assert.equal(chapters[0]!.title, "Chapter 1 Cellular Transport");

			const figures = mgr.store.listFigures(doc.id);
			assert.equal(figures.length, 1);
			const assetAbs = mgr.resolveDocumentAssetPath(doc.id, "images/fig1.png");
			assert.ok(assetAbs && fs.existsSync(assetAbs));

			const searchHits = mgr.store.search("Phospholipid bilayer", { docId: doc.id });
			assert.equal(searchHits.length, 1);
			assert.equal(searchHits[0]!.docId, doc.id);
			assert.match(searchHits[0]!.snippet, /Phospholipid bilayer/);
		} finally {
			mgr.close();
			await fsp.rm(rootDir, { recursive: true, force: true });
			await fsp.rm(srcDir, { recursive: true, force: true });
		}
	});

	it("bulk purgeAllParsedOriginalPdfs purges only parsed docs and leaves unparsed docs untouched", async () => {
		const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-bulk-"));
		const srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-purge-src-"));
		const mgr = new LibraryManager({ rootDir });
		try {
			const contentA = "%PDF-1.4\n" + "A".repeat(3000);
			const contentB = "%PDF-1.4\n" + "B".repeat(5000);
			const contentU = "%PDF-1.4\n" + "U".repeat(7000);

			const docA = await createParsedDocFixture(mgr, srcDir, {
				filename: "book-a.pdf",
				title: "Parsed Book A",
				originalContent: contentA,
				markdownContent: "# Book A\n\nEigenvalues and eigenvectors.\n",
			});
			const docB = await createParsedDocFixture(mgr, srcDir, {
				filename: "book-b.pdf",
				title: "Parsed Book B",
				originalContent: contentB,
				markdownContent: "# Book B\n\nThermodynamics entropy.\n",
			});

			const unparsedSrc = path.join(srcDir, "book-unparsed.pdf");
			await fsp.writeFile(unparsedSrc, contentU, "utf8");
			const { document: docU } = await mgr.importFileFromPath({
				sourcePath: unparsedSrc,
				title: "Unparsed Book U",
			});

			const expectedFreed = Buffer.byteLength(contentA, "utf8") + Buffer.byteLength(contentB, "utf8");
			const summaryBefore = await mgr.getStorageSummary();
			assert.equal(summaryBefore.parsedOriginalCount, 2);
			assert.equal(summaryBefore.parsedOriginalBytes, expectedFreed);

			const bulkRes = await mgr.purgeAllParsedOriginalPdfs();
			assert.equal(bulkRes.purgedCount, 2);
			assert.equal(bulkRes.freedBytes, expectedFreed);
			assert.deepEqual([...bulkRes.docIds].sort(), [docA.id, docB.id].sort());

			// Parsed originals are gone; parsed Markdown & search still work.
			assert.equal(fs.existsSync(path.join(rootDir, docA.originalRelPath)), false);
			assert.equal(fs.existsSync(path.join(rootDir, docB.originalRelPath)), false);
			assert.ok((await mgr.readDocumentMarkdown(docA.id))?.includes("Eigenvalues"));
			assert.ok((await mgr.readDocumentMarkdown(docB.id))?.includes("Thermodynamics"));
			assert.equal(mgr.store.search("Eigenvalues").length, 1);
			assert.equal(mgr.store.search("Thermodynamics").length, 1);

			// Unparsed original is completely untouched.
			assert.equal(fs.existsSync(path.join(rootDir, docU.originalRelPath)), true);
			const freshU = mgr.store.getDocument(docU.id)!;
			assert.equal(freshU.sizeBytes, Buffer.byteLength(contentU, "utf8"));
			assert.equal(freshU.sourceMeta.originalPurged, undefined);

			const summaryAfter = await mgr.getStorageSummary();
			assert.equal(summaryAfter.parsedOriginalCount, 0);
			assert.equal(summaryAfter.parsedOriginalBytes, 0);
		} finally {
			mgr.close();
			await fsp.rm(rootDir, { recursive: true, force: true });
			await fsp.rm(srcDir, { recursive: true, force: true });
		}
	});
});
