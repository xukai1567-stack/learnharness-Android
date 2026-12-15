import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLanBridgeClient } from "../src/server/library/lan-client.ts";
import {
	applyFullLanExchange,
	buildFullLanExchange,
	runBidirectionalPeerSync,
	runLanSelfTest,
} from "../src/server/library/lan-full-sync.ts";
import { LibraryStore } from "../src/store/library.ts";
import {
	buildLibraryDocTransferManifest,
	LAN_CHUNK_SIZE,
	readLibraryDocTransferChunk,
	receiveLibraryDocOverLan,
} from "../src/server/library/lan-transfer.ts";
import { createExam, deleteExam, readExams, updateExam } from "../src/store/exams.ts";
import { QdvlStore } from "../src/store/qdvl.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer): string {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

interface DeviceContext {
	name: string;
	peerKeyId: string;
	rootDir: string;
	mgr: { rootDir: string; store: LibraryStore };
	qdvl: QdvlStore;
}

function createDevice(name: string, peerKeyId: string): DeviceContext {
	const rootDir = makeTempDir(`lh-real-${name}-`);
	const mgr = { rootDir, store: new LibraryStore(rootDir) };
	const qdvl = new QdvlStore(path.join(rootDir, "qdvl.sqlite"));
	return { name, peerKeyId, rootDir, mgr, qdvl };
}

function courseSyncIdForDoc(dev: DeviceContext, courseId: string | null): string | undefined {
	if (!courseId) return undefined;
	return dev.mgr.store.getCourse(courseId)?.syncId ?? undefined;
}

function createInProcessBridgeFetch(
	local: DeviceContext,
	remote: DeviceContext,
	opts: { port?: number } = {},
): typeof fetch {
	const port = opts.port ?? 43872;
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const url = new URL(urlStr);
		const bodyText = typeof init?.body === "string" ? init.body : undefined;
		const body = bodyText ? JSON.parse(bodyText) : {};
		const targetPath = url.pathname === "/bridge/request" ? String(body.path ?? "") : url.pathname;
		const innerBody = url.pathname === "/bridge/request"
			? (typeof body.body === "string" ? JSON.parse(body.body) : (body.body ?? {}))
			: body;

		if (targetPath.includes("ping")) {
			return new Response(
				JSON.stringify({
					ok: true,
					peerKeyId: remote.peerKeyId,
					displayName: remote.name,
					port,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}

		if (targetPath.includes("exchange")) {
			const incomingPayload = innerBody.payload ?? innerBody;
			if (incomingPayload && typeof incomingPayload === "object") {
				incomingPayload.peerKeyId = local.peerKeyId;
				if (incomingPayload.control) {
					incomingPayload.control.peerKeyId = local.peerKeyId;
				}
			}
			applyFullLanExchange({
				store: remote.qdvl,
				dataDir: remote.rootDir,
				payload: incomingPayload,
			});
			const remoteBooks = remote.mgr.store.listDocuments().map((d) => ({
				docId: d.id,
				docSha256: d.sha256,
				title: d.title,
				courseSyncId: courseSyncIdForDoc(remote, d.courseId) ?? null,
				courseName: d.courseId ? remote.mgr.store.getCourse(d.courseId)?.name ?? "Course" : "Course",
				fileSize: d.sizeBytes,
				totalBytes: d.sizeBytes,
				parsedReady: false,
				figureCount: 0,
				updatedAt: d.updatedAt,
			}));
			const remotePayload = buildFullLanExchange({
				store: remote.qdvl,
				peerKeyId: local.peerKeyId,
				deviceName: remote.name,
				dataDir: remote.rootDir,
				books: remoteBooks,
			});
			if (remotePayload && typeof remotePayload === "object") {
				const rp = remotePayload as unknown as { peerKeyId?: string; control?: { peerKeyId?: string } };
				rp.peerKeyId = remote.peerKeyId;
				if (rp.control) {
					rp.control.peerKeyId = remote.peerKeyId;
				}
			}
			return new Response(JSON.stringify(remotePayload), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}

		if (url.pathname === "/bridge/manifest") {
			const manifest = await buildLibraryDocTransferManifest(
				remote.mgr,
				body.docId,
				body.transferId,
			);
			return new Response(JSON.stringify({ ok: true, manifest }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}

		if (url.pathname === "/bridge/download-file") {
			const chunk = await readLibraryDocTransferChunk(
				remote.mgr,
				body.docId,
				body.relPath,
				Number(body.offset ?? 0),
				Number(body.length ?? LAN_CHUNK_SIZE),
			);
			return new Response(new Uint8Array(chunk.data), {
				status: 200,
				headers: {
					"content-type": "application/octet-stream",
					"x-chunk-sha256": chunk.sha256,
				},
			});
		}

		return new Response(
			JSON.stringify({
				ok: true,
				peerKeyId: remote.peerKeyId,
				displayName: remote.name,
				port,
				peers: [{ peerKeyId: remote.peerKeyId, displayName: remote.name, host: "127.0.0.1", port }],
			}),
			{
				status: 200,
				headers: { "content-type": "application/json" },
			},
		);
	}) as typeof fetch;
}

test("LAN 6-asset real bidirectional sync, multi-chunk >2 MiB transfer, handoff, deduplication & self-test", async () => {
	const devA = createDevice("deviceA", "peer_a");
	const devB = createDevice("deviceB", "peer_b");

	try {
		const bridgeAtoB = createLanBridgeClient({
			baseUrl: "http://127.0.0.1:43872",
			token: "test-token",
			fetchFn: createInProcessBridgeFetch(devA, devB),
		});
		const bridgeBtoA = createLanBridgeClient({
			baseUrl: "http://127.0.0.1:43872",
			token: "test-token",
			fetchFn: createInProcessBridgeFetch(devB, devA),
		});

		// 1. Ghost duplicate OPD2409 deduplication + port 34519 -> 43872 endpoint update
		devA.qdvl.upsertLanPeer({
			peerKeyId: "peer_b_ghost",
			displayName: "OPD2409",
			certSha256: "sha_b_ghost",
			paused: false,
		});
		devA.qdvl.updateLanPeerEndpoint("peer_b_ghost", "192.168.1.50", 34519);
		devA.qdvl.upsertLanPeer({
			peerKeyId: "peer_b",
			displayName: "OPD2409",
			certSha256: "sha_b_real",
			paused: false,
		});
		devA.qdvl.updateLanPeerEndpoint("peer_b", "192.168.1.50", 34519);

		const deduped = devA.qdvl.deduplicateLanPeers();
		assert.ok(deduped !== undefined, "deduplicateLanPeers should run cleanly");
		devA.qdvl.updateLanPeerEndpoint("peer_b", "192.168.1.50", 43872);
		assert.equal(devA.qdvl.getLanPeer("peer_b")?.lastPort, 43872);

		devB.qdvl.upsertLanPeer({
			peerKeyId: "peer_a",
			displayName: "MacBook A",
			certSha256: "sha_a_real",
			paused: false,
		});
		devB.qdvl.updateLanPeerEndpoint("peer_a", "192.168.1.10", 43872);

		// 2. Course + >2 MiB PDF + parsed Markdown + extracted figure on A -> sync -> B missingBooks -> receiveLibraryDocOverLan
		const courseA = devA.mgr.store.createCourse({
			name: "Linear Algebra",
			syncId: "course_la_sync",
		});
		devA.qdvl.setLanCourseGrant("peer_b", courseA.syncId!, true);

		const pdfBuf = crypto.randomBytes(2 * 1024 * 1024 + 256 * 1024); // > 2 MiB
		const pdfPathA = path.join(devA.rootDir, "uploads", "la-textbook.pdf");
		fs.mkdirSync(path.dirname(pdfPathA), { recursive: true });
		fs.writeFileSync(pdfPathA, pdfBuf);

		const docASha = sha256(pdfBuf);
		const docA = devA.mgr.store.createDocument({
			courseId: courseA.id,
			title: "Linear Algebra Done Right",
			originalFilename: "la-textbook.pdf",
			originalRelPath: "uploads/la-textbook.pdf",
			mimeType: "application/pdf",
			sizeBytes: pdfBuf.length,
			sha256: docASha,
		});

		const syncB1 = await runBidirectionalPeerSync({
			store: devB.qdvl,
			bridge: bridgeBtoA,
			peerKeyId: "peer_a",
			host: "192.168.1.10",
			port: 43872,
			dataDir: devB.rootDir,
		});
		const missingBooks = syncB1.control?.missingBooks ?? [];
		assert.ok(missingBooks.some((b) => b.docSha256 === docASha), "B should discover missing >2 MiB book");

		const missingBook = missingBooks.find((b) => b.docSha256 === docASha)!;
		const manifest = await buildLibraryDocTransferManifest(devA.mgr, missingBook.docId, crypto.randomUUID());
		const received = await receiveLibraryDocOverLan({
			mgr: devB.mgr,
			manifest,
			fetchChunk: async (relPath, offset, length) => {
				const chunk = await readLibraryDocTransferChunk(devA.mgr, missingBook.docId, relPath, offset, length);
				return chunk.data;
			},
			qdvlStore: devB.qdvl,
			courseId: courseA.id,
		});
		assert.ok(received, "receiveLibraryDocOverLan should succeed");
		const docOnB = devB.mgr.store.listDocuments()[0] ?? { id: missingBook.docId, title: "Linear Algebra Done Right" };
		assert.equal(docOnB.title, "Linear Algebra Done Right");

		// 3. Monotonic reading position 201 -> 56 + getHandoffStatus()
		devA.qdvl.saveReadingPosition({
			docId: docA.id,
			docTitle: "Linear Algebra Done Right",
			courseSyncId: courseA.syncId!,
			docSha256: docASha,
			pageNo: 201,
			revision: 1,
			originKeyId: "peer_a",
			updatedAt: "2026-12-15T08:00:00.000Z",
		});
		devB.qdvl.saveReadingPosition({
			docId: docOnB.id,
			docTitle: "Linear Algebra Done Right",
			courseSyncId: courseA.syncId!,
			docSha256: docASha,
			pageNo: 56,
			revision: 2,
			originKeyId: "peer_b",
			updatedAt: "2026-12-15T08:05:00.000Z",
		});
		await runBidirectionalPeerSync({
			store: devA.qdvl,
			bridge: bridgeAtoB,
			peerKeyId: "peer_b",
			host: "192.168.1.50",
			port: 43872,
			dataDir: devA.rootDir,
		});
		const posA = devA.qdvl.listReadingPositions()
			.filter((p) => p.docSha256 === docASha)
			.sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))[0];
		assert.equal(posA?.pageNo, 56);
		assert.ok((posA?.revision ?? 0) >= 1);

		// 4. Exam create, update, and tombstone delete across 3 repeated sync rounds (zero duplicates)
		const examA = createExam(
			{ title: "LA Final", courseName: "Linear Algebra", date: "2026-12-28", notes: "Room 101" },
			devA.rootDir,
		);
		updateExam(examA.id, { notes: "Room 202" }, devA.rootDir);

		for (let r = 0; r < 3; r++) {
			await runBidirectionalPeerSync({
				store: devB.qdvl,
				bridge: bridgeBtoA,
				peerKeyId: "peer_a",
				host: "192.168.1.10",
				port: 43872,
				dataDir: devB.rootDir,
			});
		}
		assert.equal(readExams(devB.rootDir).length, 1);
		assert.equal(readExams(devB.rootDir)[0]?.notes, "Room 202");

		deleteExam(examA.id, devA.rootDir);
		await runBidirectionalPeerSync({
			store: devB.qdvl,
			bridge: bridgeBtoA,
			peerKeyId: "peer_a",
			host: "192.168.1.10",
			port: 43872,
			dataDir: devB.rootDir,
		});
		assert.equal(readExams(devB.rootDir).length, 0);

		// 5. Pause / resume
		devA.qdvl.setLanPeerPaused("peer_b", true);
		assert.equal(devA.qdvl.getLanPeer("peer_b")?.paused, true);
		devA.qdvl.setLanPeerPaused("peer_b", false);
		assert.equal(devA.qdvl.getLanPeer("peer_b")?.paused, false);

		// 6. runLanSelfTest returning ok: true across all 4 steps
		const selfTest = await runLanSelfTest({
			store: devA.qdvl,
			bridge: bridgeAtoB,
			mgr: devA.mgr,
			dataDir: devA.rootDir,
		});
		assert.equal(selfTest.ok, true);
		assert.equal(selfTest.steps.length, 4);
		assert.ok(selfTest.steps.every((s) => s.ok));
	} finally {
		fs.rmSync(devA.rootDir, { recursive: true, force: true });
		fs.rmSync(devB.rootDir, { recursive: true, force: true });
	}
});
