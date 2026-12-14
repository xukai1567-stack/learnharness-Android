import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	deleteAndroidShareBatch,
	isValidAndroidShareId,
	readAndroidShareBatch,
	resolveAndroidShareFile,
} from "../src/server/android-share.ts";
import {
	uploadShareImagesForAi,
	validateUploadedSharePaths,
} from "../components/android-share-router.tsx";

let tmpDataDir = "";

function writeBatch(
	shareId: string,
	manifest: unknown,
	files: Record<string, Buffer | string> = {},
): string {
	const batchDir = path.join(tmpDataDir, "shared-inbox", shareId);
	fs.mkdirSync(batchDir, { recursive: true });
	fs.writeFileSync(path.join(batchDir, "share.json"), JSON.stringify(manifest, null, 2), "utf8");
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(batchDir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	return batchDir;
}

describe("android-share server utilities", () => {
	beforeEach(() => {
		tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-android-share-test-"));
	});

	afterEach(() => {
		if (tmpDataDir) {
			fs.rmSync(tmpDataDir, { recursive: true, force: true });
			tmpDataDir = "";
		}
	});

	it("validates shareId format strictly", () => {
		assert.equal(isValidAndroidShareId("abcd"), true);
		assert.equal(isValidAndroidShareId("share_2026-12-14_abc123"), true);
		assert.equal(isValidAndroidShareId("abc"), false);
		assert.equal(isValidAndroidShareId("../escape"), false);
		assert.equal(isValidAndroidShareId("foo/bar"), false);
		assert.equal(isValidAndroidShareId("bad id!"), false);
		assert.equal(isValidAndroidShareId("a".repeat(81)), false);
	});

	it("reads valid pdf, images, and text share batches", () => {
		writeBatch(
			"share_pdf_001",
			{
				id: "share_pdf_001",
				kind: "pdf",
				createdAt: "2026-12-14T03:00:00Z",
				files: [
					{
						name: "linear-algebra.pdf",
						mimeType: "application/pdf",
						size: 1234,
						relPath: "files/0-linear-algebra.pdf",
					},
				],
			},
			{ "files/0-linear-algebra.pdf": Buffer.from("%PDF-1.4\n") },
		);

		const pdfBatch = readAndroidShareBatch("share_pdf_001", tmpDataDir);
		assert.ok(pdfBatch);
		assert.equal(pdfBatch.id, "share_pdf_001");
		assert.equal(pdfBatch.kind, "pdf");
		assert.equal(pdfBatch.files.length, 1);
		assert.equal(pdfBatch.files[0]?.name, "linear-algebra.pdf");

		writeBatch("share_text_001", {
			id: "share_text_001",
			kind: "text",
			createdAt: "2026-12-14T03:01:00Z",
			text: "Explain Green's theorem",
			files: [],
		});
		const textBatch = readAndroidShareBatch("share_text_001", tmpDataDir);
		assert.ok(textBatch);
		assert.equal(textBatch.kind, "text");
		assert.equal(textBatch.text, "Explain Green's theorem");
		assert.deepEqual(textBatch.files, []);
	});

	it("returns null for missing batch, invalid JSON, invalid kind, or traversal shareId", () => {
		assert.equal(readAndroidShareBatch("missing_001", tmpDataDir), null);
		assert.equal(readAndroidShareBatch("../escape", tmpDataDir), null);
		assert.equal(readAndroidShareBatch("nested/id", tmpDataDir), null);

		const badJsonDir = path.join(tmpDataDir, "shared-inbox", "bad_json_001");
		fs.mkdirSync(badJsonDir, { recursive: true });
		fs.writeFileSync(path.join(badJsonDir, "share.json"), "{not-json", "utf8");
		assert.equal(readAndroidShareBatch("bad_json_001", tmpDataDir), null);

		writeBatch("bad_kind_001", {
			id: "bad_kind_001",
			kind: "audio",
			createdAt: "2026-12-14T03:00:00Z",
			files: [],
		});
		assert.equal(readAndroidShareBatch("bad_kind_001", tmpDataDir), null);
	});

	it("resolves valid staged files and rejects out-of-bounds indices", () => {
		const payload = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]);
		writeBatch(
			"share_img_001",
			{
				id: "share_img_001",
				kind: "images",
				createdAt: "2026-12-14T03:00:00Z",
				files: [
					{
						name: "timetable.png",
						mimeType: "image/png",
						size: payload.length,
						relPath: "files/0.png",
					},
				],
			},
			{ "files/0.png": payload },
		);

		const resolved = resolveAndroidShareFile("share_img_001", 0, tmpDataDir);
		assert.ok(resolved);
		assert.equal(resolved.name, "timetable.png");
		assert.equal(resolved.mimeType, "image/png");
		assert.equal(resolved.size, payload.length);
		assert.equal(fs.readFileSync(resolved.absPath).equals(payload), true);

		assert.equal(resolveAndroidShareFile("share_img_001", -1, tmpDataDir), null);
		assert.equal(resolveAndroidShareFile("share_img_001", 1, tmpDataDir), null);
		assert.equal(resolveAndroidShareFile("share_img_001", 0.5, tmpDataDir), null);
	});

	it("rejects path traversal and symlink escapes in relPath", () => {
		const outsideFile = path.join(tmpDataDir, "secret.txt");
		fs.writeFileSync(outsideFile, "top-secret", "utf8");

		const batchDir = writeBatch("share_evil_001", {
			id: "share_evil_001",
			kind: "pdf",
			createdAt: "2026-12-14T03:00:00Z",
			files: [
				{
					name: "escape1.pdf",
					mimeType: "application/pdf",
					size: 10,
					relPath: "../../secret.txt",
				},
				{
					name: "escape2.pdf",
					mimeType: "application/pdf",
					size: 10,
					relPath: outsideFile,
				},
				{
					name: "escape3.pdf",
					mimeType: "application/pdf",
					size: 10,
					relPath: "files/link.txt",
				},
			],
		});

		const filesDir = path.join(batchDir, "files");
		fs.mkdirSync(filesDir, { recursive: true });
		fs.symlinkSync(outsideFile, path.join(filesDir, "link.txt"));

		assert.equal(resolveAndroidShareFile("share_evil_001", 0, tmpDataDir), null);
		assert.equal(resolveAndroidShareFile("share_evil_001", 1, tmpDataDir), null);
		assert.equal(resolveAndroidShareFile("share_evil_001", 2, tmpDataDir), null);
	});

	it("deletes share batches safely without affecting sibling batches", () => {
		const keepDir = writeBatch("share_keep_001", {
			id: "share_keep_001",
			kind: "text",
			createdAt: "2026-12-14T03:00:00Z",
			text: "keep me",
			files: [],
		});
		const dropDir = writeBatch(
			"share_drop_001",
			{
				id: "share_drop_001",
				kind: "pdf",
				createdAt: "2026-12-14T03:00:00Z",
				files: [
					{
						name: "notes.pdf",
						mimeType: "application/pdf",
						size: 5,
						relPath: "notes.pdf",
					},
				],
			},
			{ "notes.pdf": "hello" },
		);

		assert.equal(deleteAndroidShareBatch("../share_keep_001", tmpDataDir), false);
		assert.equal(deleteAndroidShareBatch("missing_batch_001", tmpDataDir), false);
		assert.equal(fs.existsSync(keepDir), true);

		assert.equal(deleteAndroidShareBatch("share_drop_001", tmpDataDir), true);
		assert.equal(fs.existsSync(dropDir), false);
		assert.equal(fs.existsSync(keepDir), true);
		assert.equal(readAndroidShareBatch("share_drop_001", tmpDataDir), null);
	});
});

describe("android share image upload validation & batch preservation", () => {
	it("rejects partial upload (5 shared, 4 returned) and empty upload in validateUploadedSharePaths", () => {
		const partial = validateUploadedSharePaths(5, [
			"/imports/a.png",
			"/imports/b.png",
			"/imports/c.png",
			"/imports/d.png",
		]);
		assert.equal(partial.ok, false);
		assert.ok(partial.error.includes("4/5"));

		const empty = validateUploadedSharePaths(5, []);
		assert.equal(empty.ok, false);

		const blankEntries = validateUploadedSharePaths(2, ["/imports/a.png", "   "]);
		assert.equal(blankEntries.ok, false);

		const invalidShape = validateUploadedSharePaths(1, null);
		assert.equal(invalidShape.ok, false);

		const full = validateUploadedSharePaths(5, [
			"/imports/1.png",
			"/imports/2.png",
			"/imports/3.png",
			"/imports/4.png",
			"/imports/5.png",
		]);
		assert.equal(full.ok, true);
		assert.equal(full.paths.length, 5);
	});

	it("preserves share batch without DELETE on partial upload (5 shared, 4 returned)", async () => {
		const files = Array.from({ length: 5 }, (_, i) => ({
			name: `photo-${i + 1}.png`,
			mimeType: "image/png",
			size: 16,
			relPath: `files/${i}.png`,
		}));
		const deleteCalls: string[] = [];

		const mockFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "DELETE") {
				deleteCalls.push(url);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("/file/")) {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			}
			if (url === "/api/android/attachments" && method === "POST") {
				return new Response(
					JSON.stringify({
						paths: ["/imports/1.png", "/imports/2.png", "/imports/3.png", "/imports/4.png"],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const result = await uploadShareImagesForAi(
			{ id: "share_partial_5", files },
			{ fetchImpl: mockFetch },
		);
		assert.equal(result.ok, false);
		assert.equal(deleteCalls.length, 0, "share batch must NOT be deleted on partial upload");
	});

	it("preserves share batch without DELETE on empty upload or HTTP error", async () => {
		const files = Array.from({ length: 5 }, (_, i) => ({
			name: `photo-${i + 1}.png`,
			mimeType: "image/png",
			size: 16,
			relPath: `files/${i}.png`,
		}));
		const deleteCalls: string[] = [];

		const emptyFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "DELETE") {
				deleteCalls.push(url);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("/file/")) {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			}
			if (url === "/api/android/attachments" && method === "POST") {
				return new Response(JSON.stringify({ paths: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("not found", { status: 404 });
		};

		const emptyResult = await uploadShareImagesForAi(
			{ id: "share_empty_5", files },
			{ fetchImpl: emptyFetch },
		);
		assert.equal(emptyResult.ok, false);
		assert.equal(deleteCalls.length, 0, "share batch must NOT be deleted on empty upload");

		const failedFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "DELETE") {
				deleteCalls.push(url);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("/file/")) {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			}
			return new Response(JSON.stringify({ error: "disk full" }), {
				status: 500,
				headers: { "Content-Type": "application/json" },
			});
		};

		const failedResult = await uploadShareImagesForAi(
			{ id: "share_err_5", files },
			{ fetchImpl: failedFetch },
		);
		assert.equal(failedResult.ok, false);
		assert.equal(deleteCalls.length, 0, "share batch must NOT be deleted on upload error");
	});

	it("deletes share batch only after confirming all 5 uploaded paths", async () => {
		const files = Array.from({ length: 5 }, (_, i) => ({
			name: `photo-${i + 1}.png`,
			mimeType: "image/png",
			size: 16,
			relPath: `files/${i}.png`,
		}));
		const events: string[] = [];

		const okFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "DELETE") {
				events.push(`DELETE:${url}`);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("/file/")) {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			}
			if (url === "/api/android/attachments" && method === "POST") {
				events.push("POST:/api/android/attachments");
				return new Response(
					JSON.stringify({
						paths: [
							"/imports/1.png",
							"/imports/2.png",
							"/imports/3.png",
							"/imports/4.png",
							"/imports/5.png",
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const okResult = await uploadShareImagesForAi(
			{ id: "share_ok_5", files },
			{ fetchImpl: okFetch },
		);
		assert.equal(okResult.ok, true);
		assert.equal(okResult.paths.length, 5);
		assert.deepEqual(events, [
			"POST:/api/android/attachments",
			"DELETE:/api/android/share/share_ok_5",
		]);
		for (const p of okResult.paths) {
			assert.ok(okResult.prompt.includes(p));
		}
	});
});
