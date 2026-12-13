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
});
