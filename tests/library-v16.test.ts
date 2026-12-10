import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import {
	buildMineruTokenSummaries,
	classifyMineruV4Failure,
	getBeijingDateString,
	LibraryManager,
	mineruCloudV4Provider,
	readMineruTokenStates,
	resetMineruTokenState,
} from "../src/server/library/index.ts";
import { LibraryStore } from "../src/store/library.ts";
import { authStore, readMineruAuth, writeMineruAuth } from "../src/store/auth.ts";

function buildMinimalZip(mdContent: string): Buffer {
	const entries = [
		{ name: "doc/full.md", data: Buffer.from(mdContent, "utf8") },
		{
			name: "doc/content_list.json",
			data: Buffer.from(JSON.stringify([{ type: "text", text: mdContent, page_idx: 0 }]), "utf8"),
		},
	];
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

describe("Library v16: MinerU multi-token priority failover & batch library classification", () => {
	it("classifies MinerU quota and invalid-token errors accurately without misclassifying parse errors", () => {
		assert.equal(classifyMineruV4Failure({ apiCode: -60018, message: "每日解析任务数量已达上限" }), "quota");
		assert.equal(classifyMineruV4Failure({ apiCode: "-60019", message: "HTML limit" }), "quota");
		assert.equal(classifyMineruV4Failure({ httpStatus: 429, message: "Too Many Requests" }), "quota");
		assert.equal(classifyMineruV4Failure({ apiCode: "A0211", message: "token expired" }), "invalid");
		assert.equal(classifyMineruV4Failure({ apiCode: "A0202", message: "Token error" }), "invalid");
		assert.equal(classifyMineruV4Failure({ httpStatus: 401, message: "Unauthorized" }), "invalid");
		// Single-file or document corruption errors must NOT mark tokens bad.
		assert.equal(classifyMineruV4Failure({ apiCode: -60006, message: "The file exceeds 600 pages" }), null);
		assert.equal(classifyMineruV4Failure({ apiCode: -60010, message: "Parsing failed, try again later" }), null);
	});

	it("persists multi-token auth entries in 0600 auth.json, masks summaries, and keeps secrets out of authVars()", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v16-auth-"));
		const prev = readMineruAuth();
		try {
			writeMineruAuth({
				tokens: [
					{ id: "tok_primary", label: "主账号", token: "secret-mineru-token-1111" },
					{ id: "tok_backup", label: "备用账号", token: "secret-mineru-token-2222" },
				],
			});
			const stored = readMineruAuth();
			assert.equal(stored.tokens?.length, 2);
			assert.equal(stored.token, "secret-mineru-token-1111");
			assert.equal(Object.hasOwn(authStore.authVars(), "LH_MINERU_AUTH"), false);

			const summaries = buildMineruTokenSummaries(stored.tokens!, tmpDir);
			assert.equal(summaries.length, 2);
			assert.equal(summaries[0]!.label, "主账号");
			assert.equal(summaries[0]!.mask, "secr••••1111");
			assert.equal(JSON.stringify(summaries).includes("secret-mineru-token"), false);
		} finally {
			writeMineruAuth(
				prev.tokens?.length || prev.customToken ? prev : undefined,
			);
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("fails over from exhausted Token #1 (-60018) to Token #2, skips #1 on next job, and auto-resets after Beijing midnight", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v16-failover-"));
		try {
			const zipBytes = buildMinimalZip("# 第1章 自动切换\n\n多 Token 顺延解析成功。");
			const seenTokensOnInit: string[] = [];
			const tokens = [
				{ id: "tok_1", label: "主号", token: "token-one-exhausted" },
				{ id: "tok_2", label: "备用2", token: "token-two-expired" },
				{ id: "tok_3", label: "备用3", token: "token-three-ok" },
			];

			const mockFetch: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				const headers = (init?.headers ?? {}) as Record<string, string>;
				const bearer = headers["Authorization"]?.replace(/^Bearer\s+/i, "") ?? "";

				if (url.endsWith("/api/v4/file-urls/batch")) {
					seenTokensOnInit.push(bearer);
					if (bearer === "token-one-exhausted") {
						return Response.json({ code: -60018, msg: "每日解析任务数量已达上限，明日再来" });
					}
					if (bearer === "token-two-expired") {
						return Response.json({ code: "A0211", msg: "Token expired" });
					}
					return Response.json({
						code: 0,
						data: {
							batch_id: `batch-${seenTokensOnInit.length}`,
							file_urls: ["https://upload.example.test/put-here"],
						},
					});
				}
				if (url === "https://upload.example.test/put-here") {
					// Drain body stream if present
					if (init?.body) {
						await new Response(init.body as BodyInit).arrayBuffer();
					}
					return new Response(null, { status: 200 });
				}
				if (url.includes("/api/v4/extract-results/batch/")) {
					return Response.json({
						code: 0,
						data: {
							extract_result: [
								{ state: "done", full_zip_url: "https://cdn.example.test/result.zip" },
							],
						},
					});
				}
				if (url === "https://cdn.example.test/result.zip") {
					return new Response(new Uint8Array(zipBytes), { status: 200 });
				}
				return new Response("Not Found", { status: 404 });
			};

			const mgr = new LibraryManager({
				rootDir: dir,
				fetcher: mockFetch,
				getAuth: () => ({ tokens }),
				pollIntervalMs: 10,
			});

			const sample = path.join(dir, "sample.pdf");
			await fsp.writeFile(sample, "%PDF-1.4\n%%EOF\n", "utf8");
			const { document: doc1 } = await mgr.importFileFromPath({ sourcePath: sample, title: "讲义1" });
			const { job: job1 } = await mgr.enqueueParse({
				docId: doc1.id,
				options: { provider: "mineru-cloud" },
				userConsented: true,
			});
			const done1 = await mgr.waitForJob(job1.id, 15_000);
			assert.equal(done1.state, "completed");
			assert.equal(done1.remoteTokenId, "tok_3");
			assert.deepEqual(seenTokensOnInit, ["token-one-exhausted", "token-two-expired", "token-three-ok"]);

			const day1States = readMineruTokenStates(dir);
			assert.equal(day1States.tok_1?.status, "exhausted");
			assert.equal(day1States.tok_1?.exhaustedDay, getBeijingDateString());
			assert.equal(day1States.tok_2?.status, "invalid");

			// Second job skips tok_1 & tok_2 immediately without wasting calls on init.
			const sample2 = path.join(dir, "sample2.pdf");
			await fsp.writeFile(sample2, "%PDF-1.4\n%2\n%%EOF\n", "utf8");
			const { document: doc2 } = await mgr.importFileFromPath({ sourcePath: sample2, title: "讲义2" });
			const { job: job2 } = await mgr.enqueueParse({
				docId: doc2.id,
				options: { provider: "mineru-cloud" },
				userConsented: true,
			});
			const done2 = await mgr.waitForJob(job2.id, 15_000);
			assert.equal(done2.state, "completed");
			assert.deepEqual(seenTokensOnInit, [
				"token-one-exhausted",
				"token-two-expired",
				"token-three-ok",
				"token-three-ok",
			]);

			// Advancing past Beijing midnight recovers tok_1 ("exhausted") but keeps tok_2 ("invalid").
			const twoDaysLater = new Date(Date.now() + 2 * 24 * 3_600_000);
			const recovered = readMineruTokenStates(dir, twoDaysLater);
			assert.equal(recovered.tok_1, undefined);
			assert.equal(recovered.tok_2?.status, "invalid");

			// Manual reset restores tok_2 cleanly.
			resetMineruTokenState("tok_2", dir);
			assert.equal(readMineruTokenStates(dir, twoDaysLater).tok_2, undefined);
			mgr.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("resets remoteBatchId and switches token when a resumed poll hits daily quota", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v16-resume-"));
		try {
			const zipBytes = buildMinimalZip("# 第2章 断点顺延\n\n轮询限额后切换成功。");
			const tokens = [
				{ id: "tok_a", label: "主号A", token: "token-a" },
				{ id: "tok_b", label: "备号B", token: "token-b" },
			];

			const store = new LibraryStore(dir);
			const origPath = path.join(dir, "originals", "doc_r", "book.pdf");
			await fsp.mkdir(path.dirname(origPath), { recursive: true });
			await fsp.writeFile(origPath, "%PDF-1.4\n%%EOF\n", "utf8");
			const doc = store.createDocument({
				id: "doc_r",
				title: "断点测试教材",
				originalFilename: "book.pdf",
				mimeType: "application/pdf",
				sizeBytes: 15,
				sha256: "abc123",
				originalRelPath: "originals/doc_r/book.pdf",
			});
			const job = store.createJob({
				docId: doc.id,
				provider: "mineru-cloud",
				options: { provider: "mineru-cloud" },
				cacheKey: "k1",
				userConsented: true,
				initialState: "queued_parse",
			});
			store.updateJob(job.id, { remoteBatchId: "old-batch-a", remoteTokenId: "tok_a" });

			const parsedOut = path.join(dir, "parsed", doc.id, job.id);
			const tmpDir = path.join(dir, "tmp");
			await fsp.mkdir(tmpDir, { recursive: true });

			const events: string[] = [];
			const mockFetch: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				const headers = (init?.headers ?? {}) as Record<string, string>;
				const bearer = headers["Authorization"]?.replace(/^Bearer\s+/i, "") ?? "";

				if (url.includes("/extract-results/batch/old-batch-a")) {
					events.push(`poll-old:${bearer}`);
					return Response.json({
						code: 0,
						data: {
							extract_result: [{ state: "failed", err_msg: "每日解析任务数量已达上限" }],
						},
					});
				}
				if (url.endsWith("/api/v4/file-urls/batch")) {
					events.push(`init:${bearer}`);
					return Response.json({
						code: 0,
						data: { batch_id: "new-batch-b", file_urls: ["https://upload.example.test/b"] },
					});
				}
				if (url === "https://upload.example.test/b") {
					if (init?.body) await new Response(init.body as BodyInit).arrayBuffer();
					return new Response(null, { status: 200 });
				}
				if (url.includes("/extract-results/batch/new-batch-b")) {
					events.push(`poll-new:${bearer}`);
					return Response.json({
						code: 0,
						data: { extract_result: [{ state: "done", full_zip_url: "https://cdn.example.test/b.zip" }] },
					});
				}
				if (url === "https://cdn.example.test/b.zip") {
					return new Response(new Uint8Array(zipBytes), { status: 200 });
				}
				return new Response("404", { status: 404 });
			};

			await mineruCloudV4Provider.execute({
				job: store.getJob(job.id)!,
				doc,
				originalFileAbs: origPath,
				parsedOutputDirAbs: parsedOut,
				tempDirAbs: tmpDir,
				libraryRootDir: dir,
				signal: new AbortController().signal,
				fetcher: mockFetch,
				getAuth: () => ({ tokens }),
				pollIntervalMs: 10,
				updateJob: (patch) => {
					store.updateJob(job.id, patch);
				},
			});

			const finalJob = store.getJob(job.id)!;
			assert.equal(finalJob.remoteBatchId, "new-batch-b");
			assert.equal(finalJob.remoteTokenId, "tok_b");
			assert.deepEqual(events, ["poll-old:token-a", "init:token-b", "poll-new:token-b"]);
			assert.equal(await fsp.readFile(path.join(parsedOut, "doc", "full.md"), "utf8"), "# 第2章 断点顺延\n\n轮询限额后切换成功。");
			store.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("migrates legacy parse_jobs without remote_token_id and batch-classifies documents cleanly", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v16-classify-"));
		try {
			// Create legacy DB missing remote_token_id column.
			const dbPath = path.join(dir, "library.db");
			const legacyDb = new DatabaseSync(dbPath);
			legacyDb.exec(`
				CREATE TABLE courses (
					id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
					folder_path TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
				);
				CREATE TABLE documents (
					id TEXT PRIMARY KEY, course_id TEXT, folder TEXT NOT NULL DEFAULT '', title TEXT NOT NULL,
					original_filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
					sha256 TEXT NOT NULL, original_rel_path TEXT NOT NULL, parsed_dir_rel_path TEXT,
					markdown_rel_path TEXT, content_list_rel_path TEXT, page_count INTEGER NOT NULL DEFAULT 0,
					parse_status TEXT NOT NULL DEFAULT 'unparsed', active_provider TEXT, cache_key TEXT,
					source_meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
				);
				CREATE TABLE parse_jobs (
					id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, provider TEXT NOT NULL, state TEXT NOT NULL,
					progress INTEGER NOT NULL DEFAULT 0, message TEXT NOT NULL DEFAULT '', options_json TEXT NOT NULL,
					cache_key TEXT NOT NULL, remote_batch_id TEXT, remote_task_id TEXT, remote_zip_url TEXT,
					user_consented INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
					error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
				);
			`);
			legacyDb.close();

			const store = new LibraryStore(dir);
			const math = store.createCourse({ name: "高等数学" });
			const d1 = store.createDocument({
				title: "高数第一章",
				originalFilename: "ch1.pdf",
				mimeType: "application/pdf",
				sizeBytes: 100,
				sha256: "s1",
				originalRelPath: "originals/d1/ch1.pdf",
			});
			const d2 = store.createDocument({
				title: "高数第二章",
				originalFilename: "ch2.pdf",
				mimeType: "application/pdf",
				sizeBytes: 200,
				sha256: "s2",
				originalRelPath: "originals/d2/ch2.pdf",
			});

			const moved = store.batchClassifyDocuments([d1.id, d2.id], {
				courseId: math.id,
				folder: "/课件/上册/",
			});
			assert.equal(moved.length, 2);
			assert.equal(moved[0]!.courseId, math.id);
			assert.equal(moved[0]!.folder, "课件/上册");
			assert.equal(store.listDocuments({ courseId: math.id, folder: "课件/上册" }).length, 2);

			// Move one back to 未分类 + root
			store.batchClassifyDocuments([d1.id], { courseId: null, folder: "" });
			assert.equal(store.listDocuments({ courseId: null }).length, 1);
			assert.equal(store.getDocument(d1.id)?.folder, "");

			// Unknown course rejected cleanly
			assert.throws(
				() => store.batchClassifyDocuments([d2.id], { courseId: "crs_nonexistent" }),
				/Course not found/,
			);
			store.close();
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
