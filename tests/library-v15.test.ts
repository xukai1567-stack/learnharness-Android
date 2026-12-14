import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	exportDocumentBundle,
	importDocumentBundle,
	LibraryManager,
	readWebDavSyncSettings,
	syncLibraryWithWebDav,
} from "../src/server/library/index.ts";
import { authStore, readWebDavAuth, writeWebDavAuth } from "../src/store/auth.ts";

describe("Library v15: .lhdoc.zip bundles & WebDAV incremental sync", () => {
	it("exports and imports .lhdoc.zip without re-parsing, deduplicates, and upgrades unparsed docs", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-b-"));
		const mgrA = new LibraryManager({ rootDir: dirA });
		const mgrB = new LibraryManager({ rootDir: dirB });
		try {
			const courseA = mgrA.store.createCourse({ name: "线性代数" });
			const src = path.join(dirA, "linalg.md");
			await fsp.writeFile(src, "# 第1章 矩阵\n\n矩阵乘法定义。\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({
				sourcePath: src,
				courseId: courseA.id,
				title: "线性代数讲义",
			});
			const { job } = await mgrA.enqueueParse({ docId: docA.id, options: { provider: "native" } });
			await mgrA.waitForJob(job.id, 15_000);

			const bundleZip = path.join(dirA, "linalg.lhdoc.zip");
			const exported = await exportDocumentBundle(mgrA, docA.id, bundleZip);
			assert.equal(fs.existsSync(exported.zipPath), true);

			// Import into fresh Manager B
			const res1 = await importDocumentBundle(mgrB, bundleZip, { ensureCourseByName: true });
			assert.equal(res1.status, "imported");
			assert.equal(res1.document.parseStatus, "parsed");
			assert.equal(mgrB.store.listChapters(res1.document.id).length, 1);
			assert.ok(mgrB.store.listCourses().some((c) => c.name === "线性代数"));

			// Duplicate import is skipped
			const res2 = await importDocumentBundle(mgrB, bundleZip, { ensureCourseByName: true });
			assert.equal(res2.status, "skipped");

			// Unparsed doc in a third manager gets upgraded by parsed bundle
			const dirC = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-c-"));
			const mgrC = new LibraryManager({ rootDir: dirC });
			try {
				await mgrC.importFileFromPath({ sourcePath: src, title: "线性代数讲义" });
				const res3 = await importDocumentBundle(mgrC, bundleZip);
				assert.equal(res3.status, "upgraded");
				assert.equal(res3.document.parseStatus, "parsed");
			} finally {
				mgrC.store.close();
				await fsp.rm(dirC, { recursive: true, force: true });
			}
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("keeps WebDAV credentials isolated from readAuth()", () => {
		const prev = readWebDavAuth();
		try {
			writeWebDavAuth({ username: "alice", password: "secret-dav-password" });
			assert.equal(readWebDavAuth().password, "secret-dav-password");
			const ordinary = authStore.authVars();
			assert.equal(Object.hasOwn(ordinary, "LH_WEBDAV_AUTH"), false);
		} finally {
			writeWebDavAuth(prev.username || prev.password ? prev : undefined);
		}
	});

	it("performs bidirectional WebDAV sync using mocked fetchImpl", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-dav-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-dav-b-"));
		const mgrA = new LibraryManager({ rootDir: dirA });
		const mgrB = new LibraryManager({ rootDir: dirB });
		const remoteFiles = new Map<string, Buffer>();

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "MKCOL" || method === "OPTIONS") {
				return new Response(null, { status: 201 });
			}
			if (method === "PUT") {
				const body = init?.body;
				const buf = Buffer.isBuffer(body)
					? body
					: typeof body === "string"
						? Buffer.from(body, "utf8")
						: Buffer.from(await new Response(body as BodyInit).arrayBuffer());
				remoteFiles.set(url, buf);
				return new Response(null, { status: 201 });
			}
			if (method === "GET") {
				const found = remoteFiles.get(url);
				if (!found) return new Response(null, { status: 404 });
				return new Response(new Uint8Array(found), { status: 200 });
			}
			return new Response(null, { status: 405 });
		};

		try {
			const src = path.join(dirA, "physics.md");
			await fsp.writeFile(src, "# 第1章 力学\n\n牛顿第二定律。\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({ sourcePath: src, title: "大学物理" });
			const { job } = await mgrA.enqueueParse({ docId: docA.id, options: { provider: "native" } });
			await mgrA.waitForJob(job.id, 15_000);

			const pushReport = await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
			});
			assert.equal(pushReport.pushed, 1);
			assert.equal(pushReport.errors.length, 0);

			const pullReport = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
			});
			assert.equal(pullReport.pulled, 1);
			assert.equal(mgrB.store.listDocuments().length, 1);
			assert.equal(mgrB.store.listDocuments()[0]?.parseStatus, "parsed");

			const secondSync = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
			});
			assert.equal(secondSync.pushed, 0);
			assert.equal(secondSync.pulled, 0);
			assert.ok(secondSync.skipped >= 1);
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("syncs exams and zh-cn-ui model cache bidirectionally via WebDAV", async () => {
		const { createExam, readExams } = await import("../src/store/exams");
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-dav-meta-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-dav-meta-b-"));
		const mgrA = new LibraryManager({ rootDir: path.join(dirA, "lib") });
		const mgrB = new LibraryManager({ rootDir: path.join(dirB, "lib") });
		const remote = new Map<string, Buffer>();

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				const buf = remote.get(url);
				return buf ? new Response(new Uint8Array(buf), { status: 200 }) : new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				const body = init?.body;
				const buf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body as Uint8Array);
				remote.set(url, buf);
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			createExam({ title: "微积分期末", date: "2026-06-20" }, dirA);
			const cacheA = path.join(dirA, "plugins", "zh-cn-ui", "data", "model-cache.json");
			await fsp.mkdir(path.dirname(cacheA), { recursive: true });
			await fsp.writeFile(cacheA, JSON.stringify({
				version: 1,
				entries: { "Exam Schedule": { zh: "考试日程", model: "gpt-4o-mini", updatedAt: "2026-12-13T10:00:00.000Z" } },
			}));

			const repA = await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			assert.equal(repA.examsSynced, 1);
			assert.equal(repA.zhCacheSynced, 1);

			const repB = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(repB.examsSynced, 1);
			assert.equal(repB.zhCacheSynced, 1);
			assert.equal(readExams(dirB)[0]?.title, "微积分期末");
			const cacheB = JSON.parse(await fsp.readFile(path.join(dirB, "plugins", "zh-cn-ui", "data", "model-cache.json"), "utf8")) as {
				entries: Record<string, { zh: string }>;
			};
			assert.equal(cacheB.entries["Exam Schedule"]?.zh, "考试日程");
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("aborts without overwriting remote on GET 503 and malformed JSON", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-err-"));
		const mgr = new LibraryManager({ rootDir: dir });
		const remoteExamsKey = "https://dav.example.com/dav/LH/meta/exams.json";
		const remoteCacheKey = "https://dav.example.com/dav/LH/meta/zh-cn-ui-cache.json";
		const putUrls: string[] = [];

		let mode: "503" | "malformed" = "503";
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === remoteExamsKey || url === remoteCacheKey) {
					if (mode === "503") return new Response("Service Unavailable", { status: 503 });
					return new Response("{not-valid-json", { status: 200, headers: { "Content-Type": "application/json" } });
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				putUrls.push(url);
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const { createExam } = await import("../src/store/exams.ts");
			createExam({ title: "线性代数", date: "2026-06-21" }, dir);
			const cacheFile = path.join(dir, "plugins", "zh-cn-ui", "data", "model-cache.json");
			await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
			await fsp.writeFile(cacheFile, JSON.stringify({
				version: 1,
				entries: { Hello: { zh: "你好", model: "gpt-4o-mini", updatedAt: "2026-12-13T10:00:00.000Z" } },
			}));

			mode = "503";
			const rep503 = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});
			assert.equal(rep503.errors.length, 2);
			assert.equal(putUrls.includes(remoteExamsKey), false);
			assert.equal(putUrls.includes(remoteCacheKey), false);

			mode = "malformed";
			const repBadJson = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});
			assert.equal(repBadJson.errors.length, 2);
			assert.equal(putUrls.includes(remoteExamsKey), false);
			assert.equal(putUrls.includes(remoteCacheKey), false);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("handles 412 Precondition Failed by re-GETting, re-merging, and retrying once", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-412-"));
		const mgr = new LibraryManager({ rootDir: dir });
		const remoteExamsKey = "https://dav.example.com/dav/LH/meta/exams.json";
		let getCount = 0;
		let putCount = 0;
		let storedBody = JSON.stringify({
			version: 1,
			exams: [{
				id: "exam_remote_1",
				title: "远程考试",
				date: "2026-06-25",
				reminderDays: 3,
				createdAt: "2026-12-13T09:00:00.000Z",
				updatedAt: "2026-12-13T09:00:00.000Z",
			}],
		});

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === remoteExamsKey) {
					getCount += 1;
					const etag = getCount === 1 ? '"v1"' : '"v2"';
					return new Response(storedBody, { status: 200, headers: { ETag: etag } });
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				if (url === remoteExamsKey) {
					putCount += 1;
					const hdrs = (init?.headers ?? {}) as Record<string, string>;
					if (putCount === 1) {
						assert.equal(hdrs["If-Match"], '"v1"');
						storedBody = JSON.stringify({
							version: 1,
							exams: [{
								id: "exam_remote_2",
								title: "并发新增考试",
								date: "2026-06-26",
								reminderDays: 3,
								createdAt: "2026-12-13T11:00:00.000Z",
								updatedAt: "2026-12-13T11:00:00.000Z",
							}],
						});
						return new Response("Precondition Failed", { status: 412 });
					}
					assert.equal(hdrs["If-Match"], '"v2"');
					storedBody = String(init?.body ?? "");
					return new Response(null, { status: 204 });
				}
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const { createExam } = await import("../src/store/exams.ts");
			createExam({ title: "本地考试", date: "2026-06-22" }, dir);
			const rep = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});
			assert.deepEqual(rep.errors, []);
			assert.equal(putCount, 2);
			const finalRemote = JSON.parse(storedBody) as { exams: Array<{ title: string }> };
			assert.equal(finalRemote.exams.some((e) => e.title === "本地考试"), true);
			assert.equal(finalRemote.exams.some((e) => e.title === "并发新增考试"), true);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("propagates exam deletion tombstones across devices without resurrecting", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-tombA-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-tombB-"));
		const mgrA = new LibraryManager({ rootDir: dirA });
		const mgrB = new LibraryManager({ rootDir: dirB });
		const remote = new Map<string, Buffer>();

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				const buf = remote.get(url);
				return buf ? new Response(new Uint8Array(buf), { status: 200, headers: { ETag: '"e1"' } }) : new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				const body = init?.body;
				const buf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body as Uint8Array);
				remote.set(url, buf);
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const { createExam, deleteExam, readExams } = await import("../src/store/exams.ts");
			const created = createExam({ title: "将被删除的考试", date: "2026-07-01" }, dirA);
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(readExams(dirB).length, 1);

			// Delete on A, sync A -> remote -> B
			assert.equal(deleteExam(created.id, dirA), true);
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(readExams(dirB).length, 0);
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("aborts main write on backup 507 and backup network error without fake warning or updating lastSyncAt", async () => {
		const { createExam, readExams } = await import("../src/store/exams.ts");
		for (const failMode of ["507", "network"] as const) {
			const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `lh-v15-bak-${failMode}-`));
			const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
			const examsUrl = "https://dav.example.com/dav/LH/meta/exams.json";
			const cacheUrl = "https://dav.example.com/dav/LH/meta/zh-cn-ui-cache.json";
			const putUrls: string[] = [];

			const mockFetch: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				const method = (init?.method || "GET").toUpperCase();
				if (method === "MKCOL") return new Response("", { status: 201 });
				if (method === "GET") {
					if (url === examsUrl) return new Response('{"version":1,"exams":[]}', { status: 200 });
					if (url === cacheUrl) return new Response('{"version":1,"entries":{}}', { status: 200 });
					return new Response("Not Found", { status: 404 });
				}
				if (method === "PUT") {
					putUrls.push(url);
					if (url.includes(".backup-")) {
						if (failMode === "507") return new Response("Insufficient Storage", { status: 507 });
						throw new Error("ECONNRESET");
					}
					return new Response("", { status: 201 });
				}
				return new Response("Method Not Allowed", { status: 405 });
			};

			try {
				createExam({ title: "解剖学", date: "2027-02-01" }, dir);
				const cacheFile = path.join(dir, "plugins", "zh-cn-ui", "data", "model-cache.json");
				await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
				await fsp.writeFile(cacheFile, JSON.stringify({
					version: 1,
					entries: { Cancel: { zh: "取消", model: "mock", updatedAt: "2026-12-14T00:00:00.000Z" } },
				}));

				const report = await syncLibraryWithWebDav(mgr, {
					direction: "both",
					settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
					authOverride: { username: "u", password: "secret-password" },
					fetchImpl: mockFetch,
					dataDir: dir,
				});

				assert.equal(report.errors.length, 2);
				assert.equal(putUrls.includes(examsUrl), false);
				assert.equal(putUrls.includes(cacheUrl), false);
				assert.equal(putUrls.filter((u) => u.includes(".backup-")).length, 2);
				assert.doesNotMatch((report.warnings ?? []).join(" "), /已先创建备份|备份成功/);
				assert.equal(readExams(dir).length, 1);
				assert.equal(readWebDavSyncSettings(mgr.rootDir).lastSyncAt, null);
				assert.doesNotMatch(report.errors.join(" "), /Authorization|secret-password|Insufficient Storage/);
			} finally {
				mgr.store.close();
				await fsp.rm(dir, { recursive: true, force: true });
			}
		}
	});

	it("treats weak ETag as non-strong and backs up exact raw HTTP response text", async () => {
		const { createExam } = await import("../src/store/exams.ts");
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-weak-etag-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		const examsUrl = "https://dav.example.com/dav/LH/meta/exams.json";
		// Intentionally non-pretty raw JSON with custom spacing/key order
		const rawRemoteText = '{"exams":[],"version":1,   "extra":true}';
		let backupBody: string | null = null;
		let mainPutIfMatch: string | null = null;
		let mainPutSeen = false;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === examsUrl) {
					return new Response(rawRemoteText, { status: 200, headers: { ETag: 'W/"weak-v1"' } });
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				if (url.includes(".backup-")) {
					backupBody = String(init?.body ?? "");
					return new Response("", { status: 201 });
				}
				if (url === examsUrl) {
					mainPutSeen = true;
					mainPutIfMatch = new Headers(init?.headers).get("If-Match");
					return new Response("", { status: 201 });
				}
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			createExam({ title: "免疫学", date: "2027-03-01" }, dir);
			const report = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});

			assert.deepEqual(report.errors, []);
			assert.equal(backupBody, rawRemoteText);
			assert.equal(mainPutSeen, true);
			assert.equal(mainPutIfMatch, null);
			assert.match((report.warnings ?? []).join(" "), /已先创建备份/);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("aborts without overwriting when remote changes before pre-write re-GET check without ETag", async () => {
		const { createExam } = await import("../src/store/exams.ts");
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-prewrite-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		const examsUrl = "https://dav.example.com/dav/LH/meta/exams.json";
		let getCount = 0;
		let mainPutCalled = false;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === examsUrl) {
					getCount++;
					if (getCount === 1) {
						return new Response('{"version":1,"exams":[]}', { status: 200 });
					}
					// Simulate concurrent remote change before main PUT
					return new Response(
						JSON.stringify({
							version: 1,
							exams: [{
								id: "remote_concurrent",
								title: "并发考试",
								date: "2027-04-01",
								reminderDays: 3,
								createdAt: "2026-12-14T00:00:00.000Z",
								updatedAt: "2026-12-14T00:00:00.000Z",
							}],
						}),
						{ status: 200 },
					);
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				if (url === examsUrl) mainPutCalled = true;
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			createExam({ title: "本地考试", date: "2027-04-02" }, dir);
			const report = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});

			assert.equal(getCount, 2);
			assert.equal(mainPutCalled, false);
			assert.equal(report.errors.length, 1);
			assert.equal(readWebDavSyncSettings(mgr.rootDir).lastSyncAt, null);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("merges concurrent index.json updates on 412 preserving both books without re-uploading bundle", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-concA-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-concB-"));
		const mgrA = new LibraryManager({ rootDir: path.join(dirA, "lib") });
		const mgrB = new LibraryManager({ rootDir: path.join(dirB, "lib") });
		const indexUrl = "https://dav.example.com/dav/LH/index.json";

		const remoteFiles = new Map<string, { buf: Buffer; etag: string }>();
		let version = 1;
		let clientBBundlePuts = 0;
		let clientBIndexPuts = 0;

		const createMockFetch = (opts?: { onClientBFirstIndexPut?: () => Promise<void> }): typeof fetch => async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				const found = remoteFiles.get(url);
				if (!found) return new Response("Not Found", { status: 404 });
				return new Response(new Uint8Array(found.buf), { status: 200, headers: { ETag: found.etag } });
			}
			if (method === "PUT") {
				if (opts?.onClientBFirstIndexPut) {
					if (url.includes("/bundles/")) clientBBundlePuts++;
					if (url === indexUrl) {
						clientBIndexPuts++;
						if (clientBIndexPuts === 1) {
							// Interleave Client A completing its sync before Client B's index PUT lands
							await opts.onClientBFirstIndexPut();
						}
					}
				}
				const reqHeaders = new Headers(init?.headers);
				const existing = remoteFiles.get(url);
				if (reqHeaders.get("If-None-Match") === "*" && existing) {
					return new Response("Precondition Failed", { status: 412 });
				}
				const ifMatch = reqHeaders.get("If-Match");
				if (ifMatch && (!existing || existing.etag !== ifMatch)) {
					return new Response("Precondition Failed", { status: 412 });
				}
				const body = init?.body;
				const buf = Buffer.isBuffer(body)
					? body
					: typeof body === "string"
						? Buffer.from(body, "utf8")
						: Buffer.from(await new Response(body as BodyInit).arrayBuffer());
				version++;
				const nextEtag = `"v${version}"`;
				remoteFiles.set(url, { buf, etag: nextEtag });
				return new Response("", { status: 201, headers: { ETag: nextEtag } });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const fileA = path.join(dirA, "book-a.md");
			await fsp.writeFile(fileA, "# Book A\n\nContent A.\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({ sourcePath: fileA, title: "教材 A" });

			const fileB = path.join(dirB, "book-b.md");
			await fsp.writeFile(fileB, "# Book B\n\nContent B.\n", "utf8");
			const { document: docB } = await mgrB.importFileFromPath({ sourcePath: fileB, title: "教材 B" });

			// Seed initial empty index with ETag "v1" so both clients start from "v1"
			remoteFiles.set(indexUrl, {
				buf: Buffer.from(JSON.stringify({ schemaVersion: 1, items: {}, updatedAt: "2026-12-14T00:00:00.000Z" }), "utf8"),
				etag: '"v1"',
			});

			const reportB = await syncLibraryWithWebDav(mgrB, {
				direction: "push",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: createMockFetch({
					onClientBFirstIndexPut: async () => {
						const reportA = await syncLibraryWithWebDav(mgrA, {
							direction: "push",
							settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
							authOverride: { username: "u", password: "p" },
							fetchImpl: createMockFetch(),
							dataDir: dirA,
						});
						assert.deepEqual(reportA.errors, []);
					},
				}),
				dataDir: dirB,
			});

			assert.deepEqual(reportB.errors, []);
			assert.equal(clientBBundlePuts, 1);
			assert.equal(clientBIndexPuts, 2);
			const finalIndex = JSON.parse(remoteFiles.get(indexUrl)!.buf.toString("utf8")) as {
				items: Record<string, { title: string }>;
			};
			assert.equal(finalIndex.items[docA.sha256]?.title, "教材 A");
			assert.equal(finalIndex.items[docB.sha256]?.title, "教材 B");
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("forbids overwriting malformed index with local pending book while still pulling independent metadata", async () => {
		const { readExams } = await import("../src/store/exams.ts");
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-bad-idx-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		const indexUrl = "https://dav.example.com/dav/LH/index.json";
		const examsUrl = "https://dav.example.com/dav/LH/meta/exams.json";
		const putUrls: string[] = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === indexUrl) return new Response("{corrupted-json", { status: 200 });
				if (url === examsUrl) {
					return Response.json({
						version: 1,
						exams: [{
							id: "exam_from_remote",
							title: "远端独立考试",
							date: "2027-05-01",
							reminderDays: 3,
							createdAt: "2026-12-14T00:00:00.000Z",
							updatedAt: "2026-12-14T00:00:00.000Z",
						}],
					});
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				putUrls.push(url);
				return new Response("", { status: 201 });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const localFile = path.join(dir, "pending.md");
			await fsp.writeFile(localFile, "# Pending Book\n\nLocal content.\n", "utf8");
			await mgr.importFileFromPath({ sourcePath: localFile, title: "本地待推送教材" });

			const report = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});

			assert.ok(report.errors.length > 0);
			assert.equal(putUrls.includes(indexUrl), false);
			assert.equal(report.pushed, 0);
			// Independent metadata (exams) still pulled cleanly
			assert.equal(readExams(dir).some((e) => e.title === "远端独立考试"), true);
			assert.equal(readWebDavSyncSettings(mgr.rootDir).lastSyncAt, null);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("read-only pull sends zero write HTTP methods even when remote is 404 and local has pending data", async () => {
		const { createExam } = await import("../src/store/exams.ts");
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-pull-ro-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		const seenMethods: string[] = [];

		const mockFetch: typeof fetch = async (_input, init) => {
			const method = (init?.method || "GET").toUpperCase();
			seenMethods.push(method);
			if (method !== "GET") {
				return new Response("Forbidden", { status: 403 });
			}
			return new Response("Not Found", { status: 404 });
		};

		try {
			const localFile = path.join(dir, "local.md");
			await fsp.writeFile(localFile, "# Local Book\n", "utf8");
			await mgr.importFileFromPath({ sourcePath: localFile, title: "本地书" });
			createExam({ title: "本地考试", date: "2027-06-01" }, dir);

			const report = await syncLibraryWithWebDav(mgr, {
				direction: "pull",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});

			assert.deepEqual(report.errors, []);
			const writeMethods = seenMethods.filter((m) => /^(MKCOL|PUT|DELETE|MOVE|COPY|PATCH|POST)$/.test(m));
			assert.deepEqual(writeMethods, []);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("stops and reports error on double 412 without unconditional overwrite", async () => {
		const { createExam } = await import("../src/store/exams.ts");
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v15-double-412-"));
		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		const examsUrl = "https://dav.example.com/dav/LH/meta/exams.json";
		let putCount = 0;
		const ifMatchHeaders: Array<string | null> = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url === examsUrl) {
					return new Response('{"version":1,"exams":[]}', {
						status: 200,
						headers: { ETag: `"v${putCount + 1}"` },
					});
				}
				return new Response("Not Found", { status: 404 });
			}
			if (method === "PUT" && url === examsUrl) {
				putCount++;
				ifMatchHeaders.push(new Headers(init?.headers).get("If-Match"));
				return new Response("Precondition Failed", { status: 412 });
			}
			return new Response("", { status: 201 });
		};

		try {
			createExam({ title: "冲突考试", date: "2027-07-01" }, dir);
			const report = await syncLibraryWithWebDav(mgr, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dir,
			});

			assert.equal(putCount, 2);
			assert.deepEqual(ifMatchHeaders, ['"v1"', '"v2"']);
			assert.equal(report.errors.length, 1);
			assert.match(report.errors[0]!, /412/);
			assert.equal(readWebDavSyncSettings(mgr.rootDir).lastSyncAt, null);
		} finally {
			mgr.store.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("Sync 2.0 Phase 1: aligns course syncId across devices so synced exam resolves library_document review target", async () => {
		const { createExam, readExams } = await import("../src/store/exams.ts");
		const { resolveExamReviewTarget } = await import("../src/server/exams/review-target.ts");
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-course-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-course-b-"));
		const mgrA = new LibraryManager({ rootDir: path.join(dirA, "lib") });
		const mgrB = new LibraryManager({ rootDir: path.join(dirB, "lib") });
		const remote = new Map<string, { buf: Buffer; etag: string }>();
		let ver = 1;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				const found = remote.get(url);
				return found
					? new Response(new Uint8Array(found.buf), { status: 200, headers: { ETag: found.etag } })
					: new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				const body = init?.body;
				const buf = Buffer.isBuffer(body)
					? body
					: typeof body === "string"
						? Buffer.from(body, "utf8")
						: Buffer.from(await new Response(body as BodyInit).arrayBuffer());
				ver++;
				const etag = `"v${ver}"`;
				remote.set(url, { buf, etag });
				return new Response("", { status: 201, headers: { ETag: etag } });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			// Device A creates a course with a textbook, an empty course, and an exam linked to the course
			const courseA = mgrA.store.createCourse({ name: "生理学" });
			const emptyCourseA = mgrA.store.createCourse({ name: "空课程测试" });
			const src = path.join(dirA, "physio.md");
			await fsp.writeFile(src, "# 第1章 细胞的基本功能\n\n静息电位与动作电位。\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({
				sourcePath: src,
				courseId: courseA.id,
				title: "生理学教材",
			});
			const { job } = await mgrA.enqueueParse({ docId: docA.id, options: { provider: "native" } });
			await mgrA.waitForJob(job.id, 15_000);

			const examA = createExam(
				{ title: "生理学期末", date: "2027-06-20", courseId: courseA.id, courseName: courseA.name },
				dirA,
			);

			const repA = await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			assert.deepEqual(repA.errors, []);
			assert.equal(repA.coursesSynced, 2);

			const repB = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.deepEqual(repB.errors, []);
			assert.equal(repB.coursesSynced, 2);

			// Device B has both courses (including empty course) with identical IDs & syncIds
			const courseB = mgrB.store.getCourse(courseA.id);
			assert.ok(courseB, "Course ID on Device B must match Device A");
			assert.equal(courseB.syncId, courseA.id);
			assert.ok(mgrB.store.getCourse(emptyCourseA.id), "Empty course must sync via meta/courses.json");

			const docsB = mgrB.store.listDocuments({ courseId: courseA.id });
			assert.equal(docsB.length, 1);
			const examsB = readExams(dirB);
			assert.equal(examsB.length, 1);
			assert.equal(examsB[0]?.courseId, courseA.id);

			// resolveExamReviewTarget on Device B resolves directly to library_document
			const targetB = resolveExamReviewTarget(examA.id, {
				listExams: () => readExams(dirB),
				listCourseDocuments: (cid) => mgrB.store.listDocuments({ courseId: cid }),
				findCourseBySyncId: (sid) => mgrB.store.findCourseBySyncId(sid),
				isLearningPathEnabled: () => false,
			});
			assert.equal(targetB.kind, "library_document");
			assert.equal(targetB.docId, docsB[0]!.id);

			// Also verify syncId fallback in resolveExamReviewTarget when a legacy local course has a different id
			const aliasedCourse = mgrB.store.createCourse({ id: "crs_local_legacy", syncId: "crs_remote_origin", name: "病理学" });
			const src2 = path.join(dirB, "patho.md");
			await fsp.writeFile(src2, "# 第1章 细胞适应\n", "utf8");
			const { document: pathoDoc } = await mgrB.importFileFromPath({
				sourcePath: src2,
				courseId: aliasedCourse.id,
				title: "病理学教材",
			});
			const legacyTarget = resolveExamReviewTarget("ex_legacy", {
				listExams: () => [{
					id: "ex_legacy",
					title: "病理学期末",
					date: "2027-07-01",
					courseId: "crs_remote_origin",
					courseName: "病理学",
					reminderDays: 3,
					createdAt: "2026-12-14T00:00:00.000Z",
					updatedAt: "2026-12-14T00:00:00.000Z",
				}],
				listCourseDocuments: (cid) => mgrB.store.listDocuments({ courseId: cid }),
				findCourseBySyncId: (sid) => mgrB.store.findCourseBySyncId(sid),
				isLearningPathEnabled: () => false,
			});
			assert.equal(legacyTarget.kind, "library_document");
			assert.equal(legacyTarget.docId, pathoDoc.id);

			// Course rename and course deletion tombstone propagate from A -> B
			mgrA.store.updateCourse(courseA.id, { name: "人体生理学" });
			mgrA.store.deleteCourse(emptyCourseA.id);
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(mgrB.store.getCourse(courseA.id)?.name, "人体生理学");
			assert.equal(mgrB.store.getCourse(emptyCourseA.id), null);
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("Sync 2.0 Phase 1: syncs textbook rename via index.json metadata without re-uploading or re-downloading .lhdoc.zip", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-ren-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-ren-b-"));
		const mgrA = new LibraryManager({ rootDir: path.join(dirA, "lib") });
		const mgrB = new LibraryManager({ rootDir: path.join(dirB, "lib") });
		const remote = new Map<string, { buf: Buffer; etag: string }>();
		let ver = 1;
		let bundlePuts = 0;
		let bundleGets = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				if (url.includes("/bundles/")) bundleGets++;
				const found = remote.get(url);
				return found
					? new Response(new Uint8Array(found.buf), { status: 200, headers: { ETag: found.etag } })
					: new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				if (url.includes("/bundles/")) bundlePuts++;
				const body = init?.body;
				const buf = Buffer.isBuffer(body)
					? body
					: typeof body === "string"
						? Buffer.from(body, "utf8")
						: Buffer.from(await new Response(body as BodyInit).arrayBuffer());
				ver++;
				const etag = `"v${ver}"`;
				remote.set(url, { buf, etag });
				return new Response("", { status: 201, headers: { ETag: etag } });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const src = path.join(dirA, "bio.md");
			await fsp.writeFile(src, "# 第1章 生物化学\n\n蛋白质结构。\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({ sourcePath: src, title: "生物化学（旧版）" });

			// Initial sync A -> B
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(bundlePuts, 1);
			assert.equal(bundleGets, 1);
			const docB = mgrB.store.listDocuments()[0]!;
			assert.equal(docB.title, "生物化学（旧版）");

			// Device A renames book -> sync A -> sync B
			mgrA.store.updateDocument(docA.id, { title: "生物化学（第9版）" });
			const repA2 = await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			assert.deepEqual(repA2.errors, []);

			const repB2 = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.deepEqual(repB2.errors, []);

			// Title updated on Device B with ZERO extra bundle uploads or downloads!
			assert.equal(mgrB.store.getDocument(docB.id)?.title, "生物化学（第9版）");
			assert.equal(bundlePuts, 1);
			assert.equal(bundleGets, 1);
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});

	it("Sync 2.0 Phase 1: enforces 3-way delete semantics (local_only never re-downloads; all_devices removes on peer)", async () => {
		const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-del-a-"));
		const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-s2-del-b-"));
		const mgrA = new LibraryManager({ rootDir: path.join(dirA, "lib") });
		const mgrB = new LibraryManager({ rootDir: path.join(dirB, "lib") });
		const remote = new Map<string, { buf: Buffer; etag: string }>();
		let ver = 1;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method || "GET").toUpperCase();
			if (method === "MKCOL") return new Response("", { status: 201 });
			if (method === "GET") {
				const found = remote.get(url);
				return found
					? new Response(new Uint8Array(found.buf), { status: 200, headers: { ETag: found.etag } })
					: new Response("Not Found", { status: 404 });
			}
			if (method === "PUT") {
				const body = init?.body;
				const buf = Buffer.isBuffer(body)
					? body
					: typeof body === "string"
						? Buffer.from(body, "utf8")
						: Buffer.from(await new Response(body as BodyInit).arrayBuffer());
				ver++;
				const etag = `"v${ver}"`;
				remote.set(url, { buf, etag });
				return new Response("", { status: 201, headers: { ETag: etag } });
			}
			return new Response("Method Not Allowed", { status: 405 });
		};

		try {
			const src1 = path.join(dirA, "book1.md");
			const src2 = path.join(dirA, "book2.md");
			await fsp.writeFile(src1, "# Book 1\nLocal delete test.\n", "utf8");
			await fsp.writeFile(src2, "# Book 2\nAll-devices delete test.\n", "utf8");
			const { document: docA1 } = await mgrA.importFileFromPath({ sourcePath: src1, title: "仅本机移除的书" });
			const { document: docA2 } = await mgrA.importFileFromPath({ sourcePath: src2, title: "全设备删除的书" });

			// Sync A -> B
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.equal(mgrB.store.listDocuments().length, 2);

			// 1. Device B performs default local_only delete of book1 -> re-sync must NOT re-download it
			const docB1 = mgrB.store.findDocumentBySha256(docA1.sha256)!;
			assert.equal(await mgrB.deleteDocument(docB1.id), true);
			assert.equal(mgrB.store.isDocLocallyExcluded(docA1.sha256), true);

			const repBLocal = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.deepEqual(repBLocal.errors, []);
			assert.equal(mgrB.store.findDocumentBySha256(docA1.sha256), null, "local_only deleted book must not re-download");
			// Device A still keeps book1 intact
			await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			assert.ok(mgrA.store.findDocumentBySha256(docA1.sha256), "Device A must keep book1 after B local_only delete");

			// Manual re-import on Device B clears local_excluded_docs
			await mgrB.importFileFromPath({ sourcePath: src1, title: "仅本机移除的书" });
			assert.equal(mgrB.store.isDocLocallyExcluded(docA1.sha256), false);

			// 2. Device A performs all_devices delete of book2 -> sync A -> sync B removes book2 on B
			assert.equal(await mgrA.deleteDocument(docA2.id, { scope: "all_devices" }), true);
			const repADel = await syncLibraryWithWebDav(mgrA, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirA,
			});
			assert.deepEqual(repADel.errors, []);

			const repBDel = await syncLibraryWithWebDav(mgrB, {
				direction: "both",
				settingsOverride: { baseUrl: "https://dav.example.com/dav", remotePath: "/LH", username: "u" },
				authOverride: { username: "u", password: "p" },
				fetchImpl: mockFetch,
				dataDir: dirB,
			});
			assert.deepEqual(repBDel.errors, []);
			assert.equal(mgrB.store.findDocumentBySha256(docA2.sha256), null, "all_devices deleted book must be removed on peer");
			assert.ok(mgrB.store.getDocDeletedTombstone(docA2.sha256), "peer must persist tombstone so book never resurrects");
		} finally {
			mgrA.store.close();
			mgrB.store.close();
			await fsp.rm(dirA, { recursive: true, force: true });
			await fsp.rm(dirB, { recursive: true, force: true });
		}
	});
});
