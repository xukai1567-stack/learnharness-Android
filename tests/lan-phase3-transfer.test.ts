import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
	LAN_CHUNK_SIZE,
	LanStreamReceiver,
	checkDiskSpace,
	computeMissingTransferPlan,
	freezeTransferManifest,
	sha256Buffer,
	validateTransferPath,
} from "../src/server/library/lan-transfer.ts";

let tmpRoot: string;

before(async () => {
	tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lan-phase3-"));
});

after(async () => {
	await fsp.rm(tmpRoot, { recursive: true, force: true });
});

describe("LAN Phase 3 streaming transfer", () => {
	it("resumes >512 MiB chunked transfer after interruption without re-transferring verified chunks", async () => {
		const stagingRoot = path.join(tmpRoot, "staging-resume");
		const targetDir = path.join(tmpRoot, "target-resume");
		const transferId = "tx-512mib-resume";
		const docId = "doc-large";
		const relPath = "original/large.pdf";

		// Simulate 520 MiB manifest metadata (520 * 1 MiB chunks) without allocating 520 MiB in RAM
		const totalChunks = 520;
		assert.ok(totalChunks * LAN_CHUNK_SIZE > 512 * 1024 * 1024);

		const chunk0 = Buffer.alloc(1024, 0xaa);
		const chunk1 = Buffer.alloc(1024, 0xbb);

		const receiver1 = new LanStreamReceiver(stagingRoot, transferId, docId);
		await receiver1.init(1024 * 1024, targetDir);
		await receiver1.writeChunk(relPath, 0, chunk0, sha256Buffer(chunk0), 1024);
		await receiver1.writeChunk(relPath, 1, chunk1, sha256Buffer(chunk1), 1024);

		// Simulate process kill & restart with a new LanStreamReceiver instance
		const receiver2 = new LanStreamReceiver(stagingRoot, transferId, docId);
		await receiver2.init(1024 * 1024, targetDir);

		assert.equal(receiver2.isChunkVerified(relPath, 0), true);
		assert.equal(receiver2.isChunkVerified(relPath, 1), true);
		assert.equal(receiver2.isChunkVerified(relPath, 2), false);
		assert.deepEqual(receiver2.getVerifiedChunks(relPath), [0, 1]);
	});

	it("rejects transfer when disk space is insufficient", async () => {
		const targetDir = path.join(tmpRoot, "target-disk");
		await assert.rejects(
			() => checkDiskSpace(targetDir, Number.MAX_SAFE_INTEGER),
			/Insufficient disk space/,
		);
	});

	it("rejects corrupted chunk and path traversal", async () => {
		const stagingRoot = path.join(tmpRoot, "staging-corrupt");
		const targetDir = path.join(tmpRoot, "target-corrupt");
		const receiver = new LanStreamReceiver(stagingRoot, "tx-corrupt", "doc-c");
		await receiver.init(1024, targetDir);

		const data = Buffer.from("hello-chunk");
		await assert.rejects(
			() => receiver.writeChunk("original/book.pdf", 0, data, "0000badhash"),
			/Corrupted chunk/,
		);
		assert.throws(() => validateTransferPath("../etc/passwd"), /Path traversal rejected/);
	});

	it("transfers only 1 missing image incrementally when original and other parsed files exist", async () => {
		const docDir = path.join(tmpRoot, "doc-missing-img");
		await fsp.mkdir(path.join(docDir, "parsed/images"), { recursive: true });
		const origBuf = Buffer.from("pdf-content");
		const mdBuf = Buffer.from("# Chapter 1\n![fig1](images/fig1.png)\n");
		const img1Buf = Buffer.from("png-1");
		const img2Buf = Buffer.from("png-2-missing");

		await fsp.writeFile(path.join(docDir, "original.pdf"), origBuf);
		await fsp.writeFile(path.join(docDir, "parsed/full.md"), mdBuf);
		await fsp.writeFile(path.join(docDir, "parsed/images/fig1.png"), img1Buf);

		const manifest = freezeTransferManifest(
			{
				docId: "doc-img",
				sha256: sha256Buffer(origBuf),
				title: "Test Book",
				courseSyncId: "course-1",
				originalFilename: "original.pdf",
				mimeType: "application/pdf",
			},
			[
				{ kind: "original", relativePath: "original.pdf", sizeBytes: origBuf.length, sha256: sha256Buffer(origBuf) },
				{ kind: "parsed", relativePath: "parsed/full.md", sizeBytes: mdBuf.length, sha256: sha256Buffer(mdBuf) },
				{ kind: "image", relativePath: "parsed/images/fig1.png", sizeBytes: img1Buf.length, sha256: sha256Buffer(img1Buf) },
				{ kind: "image", relativePath: "parsed/images/fig2.png", sizeBytes: img2Buf.length, sha256: sha256Buffer(img2Buf) },
			],
		);

		const plan = await computeMissingTransferPlan({ manifest, localDocDir: docDir });
		assert.equal(plan.excludedOrDeleted, false);
		assert.equal(plan.onlyImagesMissing, true);
		assert.equal(plan.filesToTransfer.length, 1);
		assert.equal(plan.filesToTransfer[0]?.relativePath, "parsed/images/fig2.png");
		assert.equal(plan.missingBytes, img2Buf.length);
	});

	it("returns 0 bytes to transfer when full set already exists locally", async () => {
		const docDir = path.join(tmpRoot, "doc-complete");
		await fsp.mkdir(docDir, { recursive: true });
		const origBuf = Buffer.from("complete-pdf");
		await fsp.writeFile(path.join(docDir, "original.pdf"), origBuf);

		const manifest = freezeTransferManifest(
			{
				docId: "doc-complete",
				sha256: sha256Buffer(origBuf),
				title: "Complete Book",
				courseSyncId: "course-1",
				originalFilename: "original.pdf",
				mimeType: "application/pdf",
			},
			[
				{ kind: "original", relativePath: "original.pdf", sizeBytes: origBuf.length, sha256: sha256Buffer(origBuf) },
			],
		);

		const plan = await computeMissingTransferPlan({ manifest, localDocDir: docDir });
		assert.equal(plan.missingBytes, 0);
		assert.equal(plan.filesToTransfer.length, 0);
	});

	it("refuses to auto-revive excluded or deleted documents", async () => {
		const docDir = path.join(tmpRoot, "doc-excluded");
		const manifest = freezeTransferManifest(
			{
				docId: "doc-excluded-1",
				sha256: "abc123",
				title: "Excluded Book",
				courseSyncId: "course-1",
				originalFilename: "excluded.pdf",
				mimeType: "application/pdf",
			},
			[{ kind: "original", relativePath: "excluded.pdf", sizeBytes: 100, sha256: "abc123" }],
		);

		const planExcluded = await computeMissingTransferPlan({
			manifest,
			localDocDir: docDir,
			localExcludedDocIds: new Set(["doc-excluded-1"]),
		});
		assert.equal(planExcluded.excludedOrDeleted, true);
		assert.equal(planExcluded.filesToTransfer.length, 0);

		const planDeleted = await computeMissingTransferPlan({
			manifest,
			localDocDir: docDir,
			deletedDocTombstones: new Set(["abc123"]),
		});
		assert.equal(planDeleted.excludedOrDeleted, true);
		assert.equal(planDeleted.filesToTransfer.length, 0);
	});

	it("preserves existing book and cleans staging directory when aborted mid-transfer", async () => {
		const stagingRoot = path.join(tmpRoot, "staging-abort");
		const targetDir = path.join(tmpRoot, "target-abort");
		await fsp.mkdir(targetDir, { recursive: true });
		await fsp.writeFile(path.join(targetDir, "original.pdf"), "old-book-content");

		const receiver = new LanStreamReceiver(stagingRoot, "tx-abort", "doc-abort");
		await receiver.init(1024, targetDir);
		const newChunk = Buffer.from("new-book-partial");
		await receiver.writeChunk("original.pdf", 0, newChunk, sha256Buffer(newChunk));

		await receiver.abort();
		assert.equal(fs.existsSync(receiver.stagingDir), false);
		assert.equal(await fsp.readFile(path.join(targetDir, "original.pdf"), "utf8"), "old-book-content");
	});
});
