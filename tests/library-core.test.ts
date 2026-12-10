import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
	computeDocumentCacheKey,
	rewriteLibraryMarkdownImages,
	validateSafeRelativePath,
} from "../src/core/library/index.ts";
import {
	assertDiskSpace,
	DiskSpaceError,
	LibraryManager,
	PrivacyConsentRequiredError,
	safeExtractZip,
	UnsafeZipError,
} from "../src/server/library/index.ts";

/** Build a real, spec-compliant ZIP buffer in memory for testing. */
function buildTestZip(
	entries: Array<{
		name: string;
		data: Buffer;
		compress?: boolean;
		unixMode?: number;
		tamperUncompressedSize?: number;
	}>,
): Buffer {
	const localChunks: Buffer[] = [];
	const centralChunks: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const method = entry.compress ? 8 : 0;
		const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;
		const crc = crc32(entry.data);
		const declaredUncomp = entry.tamperUncompressedSize ?? entry.data.length;

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6); // UTF-8 flag
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(payload.length, 18);
		local.writeUInt32LE(declaredUncomp, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		localChunks.push(local, nameBuf, payload);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(0x031e, 4); // UNIX creator
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(payload.length, 20);
		cd.writeUInt32LE(declaredUncomp, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(((entry.unixMode ?? 0o100644) << 16) >>> 0, 38);
		cd.writeUInt32LE(offset, 42);
		centralChunks.push(cd, nameBuf);

		offset += local.length + nameBuf.length + payload.length;
	}

	const cdBuf = Buffer.concat(centralChunks);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);

	return Buffer.concat([...localChunks, cdBuf, eocd]);
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-library-test-"));
	try {
		return await fn(dir);
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
}

/** Sample valid MinerU ZIP containing Chinese headings, chemical formula, table, and PNG figure. */
function makeSampleMinerUZip(): Buffer {
	const tinyPng = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	);
	const md = [
		"# 第一章 苯环与芳香族化合物",
		"",
		"苯（$\text{C}_6\text{H}_6$）具有典型的共轭大 $\\pi$ 键结构。",
		"",
		"![图1-1 苯环结构式](images/benzene_ring.png)",
		"",
		"## 1.1 亲电取代反应",
		"",
		"卤代反应与硝化反应是芳香族化学的核心内容。",
	].join("\n");

	const contentList = [
		{ type: "text", text: "第一章 苯环与芳香族化合物", text_level: 1, page_idx: 0 },
		{ type: "text", text: "苯（C6H6）具有典型的共轭大π键结构。", page_idx: 0 },
		{
			type: "image",
			img_path: "images/benzene_ring.png",
			image_caption: ["图1-1 苯环结构式"],
			page_idx: 0,
			bbox: [100, 200, 400, 500],
		},
		{ type: "text", text: "1.1 亲电取代反应", text_level: 2, page_idx: 1 },
		{ type: "text", text: "卤代反应与硝化反应是芳香族化学的核心内容。Electrophilic substitution.", page_idx: 1 },
		{
			type: "table",
			img_path: "images/table_1.png",
			table_caption: ["表1-1 常见取代基定位效应"],
			table_body: "| 取代基 | 定位效应 |\n|---|---|\n| -OH | 邻对位 |",
			page_idx: 1,
		},
	];

	return buildTestZip([
		{ name: "有机化学/full.md", data: Buffer.from(md, "utf8"), compress: true },
		{ name: "有机化学/auto_content_list.json", data: Buffer.from(JSON.stringify(contentList), "utf8"), compress: true },
		{ name: "有机化学/images/benzene_ring.png", data: tinyPng, compress: false },
		{ name: "有机化学/images/table_1.png", data: tinyPng, compress: false },
	]);
}

describe("Library Phase 1: Pure Core & Safe ZIP", () => {
	it("validates safe relative paths and rewrites Markdown image URLs", () => {
		assert.equal(validateSafeRelativePath("有机化学/images/图1.png"), "有机化学/images/图1.png");
		assert.throws(() => validateSafeRelativePath("../secret.txt"));
		assert.throws(() => validateSafeRelativePath("/etc/passwd"));
		assert.throws(() => validateSafeRelativePath("a/../../b"));
		assert.throws(() => validateSafeRelativePath("C:\\Windows\\system32"));

		const rewritten = rewriteLibraryMarkdownImages("![苯环](images/图 1.png) and ![](https://example.com/a.png)", "doc_123");
		assert.ok(rewritten.includes("/api/library/documents/doc_123/assets/images/%E5%9B%BE%201.png"));
		assert.ok(rewritten.includes("https://example.com/a.png"));
	});

	it("extracts valid MinerU ZIP with Chinese paths and rejects traversal / symlinks / zip bombs", async () => {
		await withTempDir(async (dir) => {
			// 1. Valid MinerU ZIP
			const goodZip = path.join(dir, "good.zip");
			await fsp.writeFile(goodZip, makeSampleMinerUZip());
			const outDir = path.join(dir, "out");
			const res = await safeExtractZip(goodZip, outDir, { minFreeReserveBytes: 0 });
			assert.equal(res.extractedFiles.length, 4);
			assert.ok(fs.existsSync(path.join(outDir, "有机化学/full.md")));

			// 2. Path traversal attack
			const evilZip = path.join(dir, "traversal.zip");
			await fsp.writeFile(evilZip, buildTestZip([{ name: "../../evil.txt", data: Buffer.from("pwn") }]));
			await assert.rejects(() => safeExtractZip(evilZip, path.join(dir, "out-evil"), { minFreeReserveBytes: 0 }), UnsafeZipError);

			// 3. Symlink entry attack
			const symlinkZip = path.join(dir, "symlink.zip");
			await fsp.writeFile(
				symlinkZip,
				buildTestZip([{ name: "link.txt", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 }]),
			);
			await assert.rejects(() => safeExtractZip(symlinkZip, path.join(dir, "out-sym"), { minFreeReserveBytes: 0 }), UnsafeZipError);

			// 4. ZIP bomb (forged header claiming 100 bytes while inflating 2 MiB of zeros)
			const bombData = Buffer.alloc(2 * 1024 * 1024, 0x41);
			const bombZip = path.join(dir, "bomb.zip");
			await fsp.writeFile(
				bombZip,
				buildTestZip([{ name: "bomb.txt", data: bombData, compress: true, tamperUncompressedSize: 100 }]),
			);
			await assert.rejects(
				() => safeExtractZip(bombZip, path.join(dir, "out-bomb"), { maxSingleFileBytes: 256 * 1024, minFreeReserveBytes: 0 }),
				UnsafeZipError,
			);
		});
	});

	it("checks disk space and throws DiskSpaceError when insufficient", async () => {
		await withTempDir(async (dir) => {
			await assert.rejects(() => assertDiskSpace(dir, Number.MAX_SAFE_INTEGER / 2, 0), DiskSpaceError);
		});
	});
});

describe("Library Phase 1: LibraryManager, Providers, Caching & Restart Recovery", () => {
	it("enforces privacy consent before cloud upload and completes MinerU v4 flow + Chinese/English search", async () => {
		await withTempDir(async (dir) => {
			const samplePdf = path.join(dir, "有机化学教材.pdf");
			await fsp.writeFile(samplePdf, Buffer.from("%PDF-1.4 fake textbook bytes for test"));
			const zipBytes = makeSampleMinerUZip();

			let initCalls = 0;
			let putCalls = 0;
			let pollCalls = 0;
			const mockFetch: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/v4/file-urls/batch") && init?.method === "POST") {
					initCalls++;
					return Response.json({
						code: 0,
						data: { batch_id: "batch-test-001", file_urls: ["https://upload.example.test/presigned"] },
					});
				}
				if (url === "https://upload.example.test/presigned" && init?.method === "PUT") {
					putCalls++;
					return new Response(null, { status: 200 });
				}
				if (url.includes("/api/v4/extract-results/batch/batch-test-001")) {
					pollCalls++;
					if (pollCalls === 1) {
						return Response.json({
							code: 0,
							data: {
								extract_result: [{ state: "running", extract_progress: { extracted_pages: 1, total_pages: 2 } }],
							},
						});
					}
					return Response.json({
						code: 0,
						data: {
							extract_result: [{ state: "done", full_zip_url: "https://cdn.example.test/result.zip" }],
						},
					});
				}
				if (url === "https://cdn.example.test/result.zip") {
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
				getAuth: () => ({ token: "test-secret-mineru-token" }),
				pollIntervalMs: 10,
				minFreeReserveBytes: 0,
			});

			try {
				const course = mgr.store.createCourse({ name: "有机化学", description: "本科核心教材" });
				const { document } = await mgr.importFileFromPath({
					sourcePath: samplePdf,
					courseId: course.id,
					folder: "第一学期",
				});

				// Must refuse cloud parse without explicit user consent!
				await assert.rejects(
					() => mgr.enqueueParse({ docId: document.id, options: { provider: "mineru-cloud" }, userConsented: false }),
					PrivacyConsentRequiredError,
				);
				assert.equal(initCalls, 0);

				// Now parse with explicit user consent
				const { job, cacheHit } = await mgr.enqueueParse({
					docId: document.id,
					options: { provider: "mineru-cloud", modelVersion: "vlm", enableFormula: true, enableTable: true },
					userConsented: true,
				});
				assert.equal(cacheHit, false);

				const doneJob = await mgr.waitForJob(job.id);
				assert.equal(doneJob.state, "completed", `Expected completed, got ${doneJob.state}: ${doneJob.error}`);
				assert.equal(initCalls, 1);
				assert.equal(putCalls, 1);
				assert.equal(pollCalls, 2);

				// Verify chapters, pages, figures (with PDF page linkage), and search
				const updatedDoc = mgr.store.getDocument(document.id)!;
				assert.equal(updatedDoc.parseStatus, "parsed");
				assert.equal(updatedDoc.pageCount, 2);
				assert.ok(fs.existsSync(mgr.resolveOriginalFilePath(document.id)!), "Original PDF must be preserved");

				const chapters = mgr.store.listChapters(document.id);
				assert.equal(chapters.length, 2);
				assert.equal(chapters[0]!.pageStart, 1);
				assert.equal(chapters[1]!.pageStart, 2);

				const figures = mgr.store.listFigures(document.id);
				assert.equal(figures.length, 2);
				assert.equal(figures[0]!.pageNo, 1);
				assert.ok(figures[0]!.caption.includes("苯环结构式"));
				assert.equal(figures[1]!.kind, "table");
				assert.equal(figures[1]!.pageNo, 2);

				// Chinese & English search
				const zhHits = mgr.store.search("亲电取代", { docId: document.id });
				assert.equal(zhHits.length, 1);
				assert.equal(zhHits[0]!.pageNo, 2);

				const enHits = mgr.store.search("Electrophilic", { docId: document.id });
				assert.equal(enHits.length, 1);
				assert.equal(enHits[0]!.pageNo, 2);

				// SHA-256 + params cache hit on duplicate import
				const { document: dupDoc } = await mgr.importFileFromPath({
					sourcePath: samplePdf,
					courseId: course.id,
				});
				const cachedRes = await mgr.enqueueParse({
					docId: dupDoc.id,
					options: { provider: "mineru-cloud", modelVersion: "vlm", enableFormula: true, enableTable: true },
					userConsented: true,
				});
				assert.equal(cachedRes.cacheHit, true);
				assert.equal(initCalls, 1, "Cache hit must not re-upload to MinerU");

				// Different parse options produce a different cache key
				const key1 = computeDocumentCacheKey(document.sha256, { provider: "mineru-cloud", isOcr: false });
				const key2 = computeDocumentCacheKey(document.sha256, { provider: "mineru-cloud", isOcr: true });
				assert.notEqual(key1, key2);

				// Delete document cleans up DB + files
				const origPath = mgr.resolveOriginalFilePath(dupDoc.id)!;
				assert.ok(await mgr.deleteDocument(dupDoc.id));
				assert.equal(fs.existsSync(origPath), false);
			} finally {
				mgr.close();
			}
		});
	});

	it("resumes an in-flight MinerU v4 job after app restart without re-uploading", async () => {
		await withTempDir(async (dir) => {
			const libDir = path.join(dir, "library");
			const samplePdf = path.join(dir, "pathology.pdf");
			await fsp.writeFile(samplePdf, Buffer.from("%PDF-1.4 pathology textbook"));
			const zipBytes = makeSampleMinerUZip();

			// First boot: import doc & persist an in-flight job with remoteBatchId already recorded.
			const mgr1 = new LibraryManager({ rootDir: libDir, minFreeReserveBytes: 0 });
			const { document } = await mgr1.importFileFromPath({ sourcePath: samplePdf });
			const job = mgr1.store.createJob({
				docId: document.id,
				provider: "mineru-cloud",
				options: { provider: "mineru-cloud", modelVersion: "vlm" },
				cacheKey: computeDocumentCacheKey(document.sha256, { provider: "mineru-cloud", modelVersion: "vlm" }),
				userConsented: true,
				initialState: "parsing",
			});
			mgr1.store.updateJob(job.id, { remoteBatchId: "batch-resume-42" });
			mgr1.close();

			// Second boot (simulated app restart): must NOT call POST /file-urls/batch!
			let uploadAttempted = false;
			let resumedPollCalled = false;
			const mockFetch: typeof fetch = async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/file-urls/batch")) {
					uploadAttempted = true;
					return new Response("should not upload", { status: 500 });
				}
				if (url.includes("/extract-results/batch/batch-resume-42")) {
					resumedPollCalled = true;
					return Response.json({
						code: 0,
						data: { extract_result: [{ state: "done", full_zip_url: "https://cdn.example.test/resumed.zip" }] },
					});
				}
				if (url === "https://cdn.example.test/resumed.zip") {
					return new Response(new Uint8Array(zipBytes), { status: 200 });
				}
				return new Response("not found", { status: 404 });
			};

			const mgr2 = new LibraryManager({
				rootDir: libDir,
				fetcher: mockFetch,
				getAuth: () => ({ token: "test-token" }),
				pollIntervalMs: 10,
				minFreeReserveBytes: 0,
			});
			try {
				const recovered = mgr2.recoverPendingJobs();
				assert.equal(recovered.length, 1);
				assert.equal(recovered[0]!.id, job.id);

				const finished = await mgr2.waitForJob(job.id);
				assert.equal(finished.state, "completed", `Resume failed: ${finished.error}`);
				assert.equal(uploadAttempted, false, "Resumed job must not re-upload");
				assert.equal(resumedPollCalled, true, "Resumed job must poll saved batch_id");
			} finally {
				mgr2.close();
			}
		});
	});

	it("supports custom self-hosted mineru-api (/file_parse JSON) and local MinerU ZIP import", async () => {
		await withTempDir(async (dir) => {
			const samplePdf = path.join(dir, "cell_bio.pdf");
			await fsp.writeFile(samplePdf, Buffer.from("%PDF-1.4 cell bio"));
			const sampleZip = path.join(dir, "preparsed.zip");
			await fsp.writeFile(sampleZip, makeSampleMinerUZip());

			const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
			const mockFetch: typeof fetch = async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url === "http://192.168.1.50:8000/file_parse") {
					return Response.json({
						results: {
							cell_bio: {
								md_content: "# 细胞结构\n\n线粒体是能量工厂。\n\n![线粒体](images/mito.png)",
								content_list: [
									{ type: "text", text: "细胞结构", text_level: 1, page_idx: 0 },
									{ type: "image", img_path: "images/mito.png", image_caption: ["线粒体电镜图"], page_idx: 0 },
								],
								images: { "mito.png": `data:image/png;base64,${tinyPngB64}` },
							},
						},
					});
				}
				return new Response("not found", { status: 404 });
			};

			const mgr = new LibraryManager({
				rootDir: path.join(dir, "library"),
				fetcher: mockFetch,
				minFreeReserveBytes: 0,
			});
			try {
				// 1. Custom self-hosted /file_parse
				const { document: customDoc } = await mgr.importFileFromPath({ sourcePath: samplePdf });
				const { job: customJob } = await mgr.enqueueParse({
					docId: customDoc.id,
					options: {
						provider: "mineru-custom",
						customBaseUrl: "http://192.168.1.50:8000",
						customProtocol: "mineru-api",
					},
					userConsented: true,
				});
				const doneCustom = await mgr.waitForJob(customJob.id);
				assert.equal(doneCustom.state, "completed", `Custom parse failed: ${doneCustom.error}`);
				assert.equal(mgr.store.listFigures(customDoc.id).length, 1);
				assert.equal(mgr.store.listFigures(customDoc.id)[0]!.caption, "线粒体电镜图");

				// 2. Local MinerU ZIP import (no consent / no network required)
				const { document: zipDoc } = await mgr.importFileFromPath({
					sourcePath: sampleZip,
					sourceMeta: { origin: "zip-import", importedFromZip: "preparsed.zip" },
				});
				const { job: zipJob } = await mgr.enqueueParse({
					docId: zipDoc.id,
					options: { provider: "mineru-zip" },
					userConsented: false,
				});
				const doneZip = await mgr.waitForJob(zipJob.id);
				assert.equal(doneZip.state, "completed", `ZIP import failed: ${doneZip.error}`);
				assert.equal(mgr.store.listChapters(zipDoc.id).length, 2);
				assert.equal(mgr.store.listFigures(zipDoc.id).length, 2);

				// 3. Simulate lost library.db (while originals/ and parsed/ remain on disk) -> auto-recover!
				mgr.close();
				await fsp.rm(path.join(dir, "library", "library.db"), { force: true });
				const mgrRecovered = new LibraryManager({ rootDir: path.join(dir, "library"), minFreeReserveBytes: 0 });
				try {
					const count = await mgrRecovered.reconcileOrphanedDocumentsFromDisk();
					assert.equal(count, 2);
					const restored = mgrRecovered.store.getDocument(zipDoc.id)!;
					assert.equal(restored.parseStatus, "parsed");
					assert.equal(mgrRecovered.store.listChapters(zipDoc.id).length, 2);
					assert.equal(mgrRecovered.store.listFigures(zipDoc.id).length, 2);
				} finally {
					mgrRecovered.close();
				}
			} finally {
				try { mgr.close(); } catch {}
			}
		});
	});
});
