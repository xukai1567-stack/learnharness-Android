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
