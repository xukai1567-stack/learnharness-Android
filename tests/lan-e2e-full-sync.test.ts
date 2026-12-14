import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createExam, readExams } from "../src/store/exams.ts";
import { QdvlStore } from "../src/store/qdvl.ts";
import { createLanBridgeClient } from "../src/server/library/lan-client.ts";
import {
	applyLanControlExchange,
	buildLocalExchangePayload,
	type LanRemoteBookSummary,
} from "../src/server/library/lan-protocol.ts";
import {
	buildDocTransferManifest,
	executeLanTransfer,
	getLanTransferProgress,
	LAN_CHUNK_SIZE,
	readDocTransferChunk,
} from "../src/server/library/lan-transfer.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("LAN E2E full sync: pairing, 201->56 reading progress, renames, exams, QDVL events, missing book discovery & 1 MiB chunked transfer", async () => {
	const dirA = makeTempDir("lh-lan-e2e-a-");
	const dirB = makeTempDir("lh-lan-e2e-b-");
	const storeA = new QdvlStore(path.join(dirA, "qdvl.sqlite"));
	const storeB = new QdvlStore(path.join(dirB, "qdvl.sqlite"));

	try {
		// 1. Bidirectional pairing + endpoint tracking
		storeA.upsertLanPeer({
			peerKeyId: "peer_b",
			displayName: "Phone B",
			certSha256: "sha_b",
			paused: false,
		});
		storeA.updateLanPeerEndpoint("peer_b", "192.168.1.20", 8443);
		storeA.setLanCourseGrant("peer_b", "course_math", true);

		storeB.upsertLanPeer({
			peerKeyId: "peer_a",
			displayName: "Desktop A",
			certSha256: "sha_a",
			paused: false,
		});
		storeB.updateLanPeerEndpoint("peer_a", "192.168.1.10", 8443);

		const peerBOnA = storeA.getLanPeer("peer_b");
		assert.equal(peerBOnA?.lastHost, "192.168.1.20");
		assert.equal(peerBOnA?.lastPort, 8443);

		// 2. Reading progress 201 -> 56 (monotonic revision)
		storeA.saveReadingPosition({
			docId: "doc_calc",
			docTitle: "Calculus",
			courseSyncId: "course_math",
			docSha256: "sha_calc",
			pageNo: 201,
			revision: 1,
			originKeyId: "peer_a",
			updatedAt: "2026-12-14T10:00:00.000Z",
		});
		storeB.saveReadingPosition({
			docId: "doc_calc",
			docTitle: "Calculus",
			courseSyncId: "course_math",
			docSha256: "sha_calc",
			pageNo: 56,
			revision: 2,
			originKeyId: "peer_b",
			updatedAt: "2026-12-14T10:05:00.000Z",
		});

		// 3. Exams on B
		const examB = createExam(
			{
				title: "Calculus Midterm",
				courseName: "Math",
				date: "2026-12-20",
				notes: "Bring calculator",
			},
			dirB,
		);
		assert.ok(examB.id);

		// 4. Remote book on B (> 1 MiB to exercise 1 MiB chunked transfer)
		const docBDir = path.join(dirB, "docs", "doc_physics");
		fs.mkdirSync(path.join(docBDir, "images"), { recursive: true });
		const bigPdf = crypto.randomBytes(LAN_CHUNK_SIZE + 128 * 1024);
		fs.writeFileSync(path.join(docBDir, "physics.pdf"), bigPdf);
		fs.writeFileSync(path.join(docBDir, "images", "fig1.png"), Buffer.from("PNG_DATA"));

		const remoteBooksOnB: LanRemoteBookSummary[] = [
			{
				docId: "doc_physics",
				docSha256: "sha_physics",
				title: "Physics I",
				courseSyncId: "course_phys",
				totalBytes: bigPdf.length + 8,
				parsedReady: true,
				figureCount: 1,
			},
		];

		// 5. Build exchange payload from B -> A (including course/doc renames + QDVL event + exams + books)
		const payloadFromB = buildLocalExchangePayload(storeB, {
			peerKeyId: "peer_b",
			deviceName: "Phone B",
			courses: [
				{
					courseSyncId: "course_math",
					courseName: "Math",
					docCount: 1,
					totalBytes: 1024,
					updatedAt: "2026-12-14T10:00:00.000Z",
				},
			],
			courseRenames: [
				{
					courseSyncId: "course_math",
					courseName: "Advanced Calculus",
					updatedAt: "2026-12-14T10:06:00.000Z",
				},
			],
			docRenames: [
				{
					docId: "doc_calc",
					docSha256: "sha_calc",
					courseSyncId: "course_math",
					title: "Calculus (2nd Ed)",
					updatedAt: "2026-12-14T10:06:00.000Z",
				},
			],
			qdvlEvents: [
				{
					eventId: "ev_rpos_1",
					kind: "reading_pos",
					payload: {
						docSha256: "sha_physics",
						docTitle: "Physics I",
						pageNo: 12,
						updatedAt: "2026-12-14T10:05:00.000Z",
					},
					deviceId: "peer_b",
					deviceLabel: "Phone B",
				},
			],
			books: remoteBooksOnB,
			dataDir: dirB,
		});

		const renamedCourses: string[] = [];
		const renamedDocs: string[] = [];
		const exchangeResult = applyLanControlExchange(storeA, payloadFromB, {
			dataDir: dirA,
			localBooks: [],
			onCourseRename: (r) => {
				renamedCourses.push(r.courseName);
			},
			onDocRename: (r) => {
				renamedDocs.push(r.title);
			},
		});

		assert.equal(exchangeResult.appliedPositions, 1);
		assert.equal(storeA.listReadingPositions().find((p) => p.docId === "doc_calc")?.pageNo, 56);
		assert.deepEqual(renamedCourses, ["Advanced Calculus"]);
		assert.deepEqual(renamedDocs, ["Calculus (2nd Ed)"]);
		assert.equal(exchangeResult.appliedExams, 1);
		assert.equal(readExams(dirA).length, 1);
		assert.ok(exchangeResult.ackSeq.length > 0);
		assert.equal(exchangeResult.missingBooks.length, 1);
		assert.equal(exchangeResult.missingBooks[0]?.docId, "doc_physics");
		assert.equal(exchangeResult.estimatedMissingBytes, bigPdf.length + 8);

		// 6. Test LanBridgeClient with injected fetch + 1 MiB chunked transfer from B -> A
		const manifestB = await buildDocTransferManifest(docBDir, "doc_physics", "course_phys");
		const client = createLanBridgeClient({
			baseUrl: "http://127.0.0.1:49999",
			token: "test-token",
			fetchFn: async (input, init) => {
				const url = String(input);
				if (url.endsWith("/bridge/download-file")) {
					const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
						relPath: string;
						targetPath: string;
					};
					const outFd = fs.openSync(reqBody.targetPath, "w");
					let offset = 0;
					try {
						while (true) {
							const chunk = await readDocTransferChunk(docBDir, reqBody.relPath, offset, LAN_CHUNK_SIZE);
							if (chunk.length === 0) break;
							fs.writeSync(outFd, chunk.data, 0, chunk.length, offset);
							offset += chunk.length;
							if (offset >= chunk.totalBytes) break;
						}
					} finally {
						fs.closeSync(outFd);
					}
					return new Response(JSON.stringify({ ok: true, bytesWritten: offset }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
			},
		});

		const localDocADir = path.join(dirA, "docs", "doc_physics");
		const transferId = "tr_e2e_1";
		const { progress } = await executeLanTransfer({
			transferId,
			manifest: manifestB,
			localDocDir: localDocADir,
			downloadFile: (req) =>
				client.downloadRemoteFile({
					host: "192.168.1.20",
					port: 8443,
					...req,
				}),
		});

		assert.equal(progress.status, "completed");
		assert.equal(progress.completedFiles, 2);
		assert.equal(getLanTransferProgress(transferId)?.status, "completed");
		assert.equal(
			fs.readFileSync(path.join(localDocADir, "physics.pdf")).equals(bigPdf),
			true,
		);
		assert.equal(
			fs.readFileSync(path.join(localDocADir, "images", "fig1.png"), "utf8"),
			"PNG_DATA",
		);
	} finally {
		storeA.close();
		storeB.close();
		fs.rmSync(dirA, { recursive: true, force: true });
		fs.rmSync(dirB, { recursive: true, force: true });
	}
});
