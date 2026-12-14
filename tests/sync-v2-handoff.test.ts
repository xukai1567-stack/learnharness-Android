import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	decryptHandoffPayload,
	encryptHandoffPayload,
	syncHandoffWithWebDav,
} from "../src/server/library/handoff-sync.ts";
import { confirmQdvlImport, listQdvlQuestions, pinQdvlEvidence, previewQdvlImport, saveQdvlCheckpoint, submitQdvlAttempt } from "../src/server/qdvl.ts";
import { QdvlStore } from "../src/store/qdvl.ts";

function makeTempDir(prefix = "lh-sync-v2-"): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildCellBiologyBank(count = 202): {
	questionMarkdown: string;
	schoolAnswerMarkdown: string;
	reviewAnswerMarkdown: string;
} {
	const qLines: string[] = ["# 第一章 医学细胞生物学选择题"];
	const sLines: string[] = ["# 第一章 医学细胞生物学选择题"];
	const rLines: string[] = ["# 第一章 医学细胞生物学选择题"];

	for (let i = 1; i <= count; i++) {
		qLines.push(
			`${i}. 医学细胞生物学第 ${i} 题：线粒体嵴（cristae）由下列哪一结构向内折叠形成？`,
			`A. 线粒体外膜 (Outer mitochondrial membrane)`,
			`B. 线粒体内膜 (Inner mitochondrial membrane)`,
			`C. 线粒体基质 (Mitochondrial matrix)`,
			`D. 膜间隙 (Intermembrane space)`,
			"",
		);
		if (i === 5) {
			// Conflict between school key and personal review -> needs_review
			sLines.push(`${i}. A`);
			rLines.push(`${i}. B (个人复盘：线粒体嵴由内膜向基质内折叠形成)`);
		} else if (i === 6) {
			// Missing key -> practice_only
		} else {
			sLines.push(`${i}. B`);
			if (i === 86 || i === 87) {
				rLines.push(`${i}. B (重点复盘：内膜含氧化磷酸化酶系)`);
			}
		}
	}

	return {
		questionMarkdown: qLines.join("\n"),
		schoolAnswerMarkdown: sLines.join("\n"),
		reviewAnswerMarkdown: rLines.join("\n"),
	};
}

interface MockWebDavServer {
	files: Map<string, { body: Buffer; etag: string }>;
	requests: Array<{ method: string; url: string }>;
	failMode: null | "401" | "507" | "network";
	fetchImpl: typeof fetch;
}

function createMockWebDavServer(): MockWebDavServer {
	const files = new Map<string, { body: Buffer; etag: string }>();
	const requests: Array<{ method: string; url: string }> = [];

	const server: MockWebDavServer = {
		files,
		requests,
		failMode: null,
		fetchImpl: async (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method ?? "GET").toUpperCase();
			requests.push({ method, url });

			if (server.failMode === "network") {
				throw new Error("ECONNREFUSED: simulated offline network failure");
			}
			if (server.failMode === "401") {
				return new Response("Unauthorized", { status: 401 });
			}
			if (server.failMode === "507" && (method === "PUT" || method === "MKCOL")) {
				return new Response("Insufficient Storage", { status: 507 });
			}

			if (method === "MKCOL" || method === "OPTIONS") {
				return new Response(null, { status: 201 });
			}

			const reqHeaders = new Headers(init?.headers);

			if (method === "PUT") {
				const existing = files.get(url);
				const ifNoneMatch = reqHeaders.get("if-none-match");
				const ifMatch = reqHeaders.get("if-match");

				if (ifNoneMatch === "*" && existing) {
					return new Response("Precondition Failed", { status: 412 });
				}
				if (ifMatch && (!existing || existing.etag !== ifMatch)) {
					return new Response("Precondition Failed", { status: 412 });
				}

				const rawBody = init?.body;
				const buf = Buffer.isBuffer(rawBody)
					? rawBody
					: typeof rawBody === "string"
						? Buffer.from(rawBody, "utf8")
						: Buffer.from(await new Response(rawBody as BodyInit).arrayBuffer());
				const etag = `"${crypto.createHash("sha1").update(buf).digest("hex")}"`;
				files.set(url, { body: buf, etag });
				return new Response(null, { status: existing ? 204 : 201, headers: { ETag: etag } });
			}

			if (method === "GET") {
				const found = files.get(url);
				if (!found) return new Response("Not Found", { status: 404 });
				return new Response(new Uint8Array(found.body), {
					status: 200,
					headers: { "Content-Type": "application/json", ETag: found.etag },
				});
			}

			return new Response("Method Not Allowed", { status: 405 });
		},
	};

	return server;
}

const DAV_SETTINGS = {
	baseUrl: "https://dav.example.com/remote.php/dav/files/student",
	remotePath: "/LearnHarnessLibrary",
	username: "student",
};
const DAV_AUTH = { username: "student", password: "app-password" };

describe("Sync 2.0 Phase 2: Per-device incremental WebDAV handoff", () => {
	it("1. Medical Cell Biology 202 questions: Phone A -> Tablet B auto-syncs bank, claims, attempt, pinned evidence, and Q87 masked recall suggestion", async () => {
		const dirA = makeTempDir("lh-phone-a-");
		const dirB = makeTempDir("lh-tablet-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			const bank = buildCellBiologyBank(202);
			const preview = previewQdvlImport({ ...bank, declaredCount: 202 });
			const confirmed = confirmQdvlImport(
				{
					courseId: "crs_cellbio",
					title: "医学细胞生物学",
					preview,
				},
				storeA,
			);
			assert.equal(confirmed.importedCount, 202);

			const questionsA = storeA.listQuestions(confirmed.workspace.id);
			const q86A = questionsA.find((q) => q.originalNo === "86")!;
			const q87A = questionsA.find((q) => q.originalNo === "87")!;
			assert.ok(q86A && q87A);

			// Phone A answers Q86, pins textbook evidence, and pauses at Q87 (masked recall)
			submitQdvlAttempt(
				{
					eventId: "evt_phoneA_q86",
					questionId: q86A.id,
					choiceIds: ["opt_B"],
					hintLevel: 0,
					confidence: "sure",
					activeMs: 5200,
					createdAt: "2026-12-14T10:00:00.000Z",
				},
				storeA,
			);

			pinQdvlEvidence(
				{
					questionId: q86A.id,
					docSha256: "sha256_cellbio_textbook_001",
					docTitle: "医学细胞生物学（第6版）",
					locatorKind: "figure",
					figureRelPath: "figures/fig_04_mitochondria.png",
					pageNo: 112,
					caption: "图4-2 线粒体超微结构与嵴",
					sourceLabel: "教材原图",
				},
				{ store: storeA },
			);

			saveQdvlCheckpoint(
				{
					courseId: "crs_cellbio",
					currentQuestionId: q87A.id,
					mode: "visual_first",
					step: "recall",
					masked: true,
					hintLevel: 1,
					draftChoiceIds: [],
					draftNote: "",
					updatedAt: "2026-12-14T10:02:00.000Z",
				},
				storeA,
			);

			assert.ok(storeA.countPendingOutboxEvents() >= 3);

			// Phone A pushes to WebDAV
			const reportA = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(reportA.ok, true, `Phone A push errors: ${reportA.errors.join("; ")}`);
			assert.equal(reportA.uploadedBanks, 1);
			assert.ok(reportA.pushedEvents >= 3);
			assert.equal(reportA.pendingOutboxCount, 0);

			// Verify isolation: only handoff/v1/ was written (no index.json / bundles / sqlite)
			for (const url of dav.files.keys()) {
				assert.ok(url.includes("/handoff/v1/"), `Unexpected non-handoff remote path: ${url}`);
				assert.equal(url.endsWith(".sqlite"), false);
			}

			// Tablet B pulls (ZERO manual JSON export/import!)
			const reportB = await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(reportB.ok, true, `Tablet B sync errors: ${reportB.errors.join("; ")}`);
			assert.equal(reportB.downloadedBanks, 1);
			assert.ok(reportB.pulledEvents >= 3);

			const listedB = listQdvlQuestions({ courseId: "crs_cellbio" }, storeB);
			assert.equal(listedB.questions.length, 202);

			// Verify school & review claims preserved on Q5 and Q86
			const q5B = listedB.questions.find((q) => q.originalNo === "5")!;
			assert.equal(q5B.status, "needs_review");
			assert.ok(q5B.claims.some((c) => c.kind === "school_key"));
			assert.ok(q5B.claims.some((c) => c.kind === "personal_review"));

			const q86B = listedB.questions.find((q) => q.originalNo === "86")!;
			assert.equal(storeB.listAttempts(q86B.id).length, 1);
			assert.equal(storeB.listAttempts(q86B.id)[0]?.isCorrect, true);

			assert.ok(listedB.workspace);
			const pinnedB = storeB.listPinnedEvidence(listedB.workspace.id, q86B.id);
			assert.equal(pinnedB.length, 1);
			assert.equal(pinnedB[0]?.docSha256, "sha256_cellbio_textbook_001");
			assert.equal(pinnedB[0]?.figureRelPath, "figures/fig_04_mitochondria.png");

			// Verify handoff suggestion points to Q87 (masked recall)
			const qdvlSuggestion = reportB.suggestions.find((s) => s.kind === "qdvl" && s.courseId === "crs_cellbio");
			assert.ok(qdvlSuggestion, "Expected QDVL handoff suggestion on Tablet B");
			assert.ok(qdvlSuggestion.detail.includes("87"), `Expected Q87 in detail, got: ${qdvlSuggestion.detail}`);
			assert.ok(qdvlSuggestion.detail.includes("遮图回忆"), `Expected 遮图回忆 in detail, got: ${qdvlSuggestion.detail}`);

			// Re-syncing Tablet B does not duplicate attempts or re-download bank
			const reportB2 = await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(reportB2.ok, true);
			assert.equal(reportB2.downloadedBanks, 0);
			assert.equal(reportB2.pulledEvents, 0);
			assert.equal(storeB.listAttempts(q86B.id).length, 1);
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("2. Concurrent offline: Phone A answers 10 offline questions, Tablet B answers 10 different offline questions -> both converge to 20 unique attempts with 0 duplicates", async () => {
		const dirA = makeTempDir("lh-offline-a-");
		const dirB = makeTempDir("lh-offline-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			// Seed bank on A and sync to B first
			const preview = previewQdvlImport(buildCellBiologyBank(30));
			const { workspace: wsA } = confirmQdvlImport({ courseId: "crs_cellbio", title: "细胞生物学", preview }, storeA);
			await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});

			const wsB = storeB.getOrCreateWorkspace("crs_cellbio");
			const questionsA = storeA.listQuestions(wsA.id);
			const questionsB = storeB.listQuestions(wsB.id);
			assert.equal(questionsB.length, 30);

			// Offline: Phone A answers Q1..Q10 (skipping Q5/Q6 or answering anyway)
			for (let i = 0; i < 10; i++) {
				const q = questionsA[i]!;
				submitQdvlAttempt(
					{
						eventId: `evt_offline_A_${i + 1}`,
						questionId: q.id,
						choiceIds: ["opt_B"],
						createdAt: `2026-12-14T11:00:${String(i).padStart(2, "0")}.000Z`,
					},
					storeA,
				);
			}

			// Offline: Tablet B answers Q11..Q20
			for (let i = 10; i < 20; i++) {
				const q = questionsB[i]!;
				submitQdvlAttempt(
					{
						eventId: `evt_offline_B_${i + 1}`,
						questionId: q.id,
						choiceIds: ["opt_B"],
						createdAt: `2026-12-14T11:05:${String(i).padStart(2, "0")}.000Z`,
					},
					storeB,
				);
			}

			// Both come online and sync
			const syncA1 = await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			const syncB1 = await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			const syncA2 = await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});

			assert.equal(syncA1.ok, true);
			assert.equal(syncB1.ok, true);
			assert.equal(syncA2.ok, true);

			const totalAttemptsA = storeA.listQuestions(wsA.id).reduce((acc, q) => acc + storeA.listAttempts(q.id).length, 0);
			const totalAttemptsB = storeB.listQuestions(wsB.id).reduce((acc, q) => acc + storeB.listAttempts(q.id).length, 0);
			assert.equal(totalAttemptsA, 20, "Phone A should have all 20 unique attempts");
			assert.equal(totalAttemptsB, 20, "Tablet B should have all 20 unique attempts");

			// Repeated sync produces 0 duplicates
			await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			await syncHandoffWithWebDav({
				direction: "both",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			const totalAttemptsA2 = storeA.listQuestions(wsA.id).reduce((acc, q) => acc + storeA.listAttempts(q.id).length, 0);
			const totalAttemptsB2 = storeB.listQuestions(wsB.id).reduce((acc, q) => acc + storeB.listAttempts(q.id).length, 0);
			assert.equal(totalAttemptsA2, 20);
			assert.equal(totalAttemptsB2, 20);
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("3. Anti-regression: Tablet B advances to Q93; replaying Phone A's older Q87 event does NOT regress Tablet B back to Q87", async () => {
		const dirA = makeTempDir("lh-antireg-a-");
		const dirB = makeTempDir("lh-antireg-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			const preview = previewQdvlImport(buildCellBiologyBank(100));
			const { workspace: wsA } = confirmQdvlImport({ courseId: "crs_cellbio", title: "细胞生物学", preview }, storeA);
			const q87A = storeA.listQuestions(wsA.id).find((q) => q.originalNo === "87")!;

			saveQdvlCheckpoint(
				{
					courseId: "crs_cellbio",
					currentQuestionId: q87A.id,
					mode: "visual_first",
					step: "recall",
					masked: true,
					hintLevel: 0,
					draftChoiceIds: [],
					draftNote: "",
					updatedAt: "2026-12-14T10:00:00.000Z",
				},
				storeA,
			);

			// Phone A pushes Q87
			await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});

			// Tablet B pulls Q87 first
			await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});

			const wsB = storeB.getOrCreateWorkspace("crs_cellbio");
			const questionsB = storeB.listQuestions(wsB.id);
			const q93B = questionsB.find((q) => q.originalNo === "93")!;
			assert.ok(q93B);

			// Tablet B advances to Q93 with newer timestamp & revision
			saveQdvlCheckpoint(
				{
					courseId: "crs_cellbio",
					currentQuestionId: q93B.id,
					mode: "question_first",
					step: "answer",
					masked: false,
					hintLevel: 0,
					draftChoiceIds: ["opt_B"],
					draftNote: "平板笔记",
					updatedAt: "2026-12-14T10:30:00.000Z",
				},
				storeB,
			);

			// Force replay of Phone A's older Q87 event by resetting peer cursor on B to 0
			const deviceAId = storeA.getSyncDeviceInfo().deviceId;
			storeB.setPeerCursor(deviceAId, 0);

			const replayReport = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(replayReport.ok, true);

			// Tablet B MUST remain at Q93 (never regressed to Q87!)
			const cpB = storeB.getCheckpoint(wsB.id);
			assert.equal(cpB?.currentQuestionId, q93B.id, "Tablet B checkpoint must NOT regress from Q93 to Q87");
			assert.equal(cpB?.draftNote, "平板笔记");
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("4. Reading handoff: Phone A reads P.201 -> Tablet B gets P.201 with anchorText -> Phone A reads back P.56 -> Tablet B gets P.56 (honors last user action, NOT max page)", async () => {
		const dirA = makeTempDir("lh-read-a-");
		const dirB = makeTempDir("lh-read-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			// Phone A reads P.201
			storeA.saveReadingPosition({
				docSha256: "sha256_textbook_cellbio",
				docId: "doc_cellbio_1",
				docTitle: "医学细胞生物学教材",
				courseId: "crs_cellbio",
				pageNo: 201,
				chapterIndex: 8,
				scrollRatio: 0.42,
				anchorText: "线粒体嵴的内膜折叠结构与ATP合酶",
				updatedAt: "2026-12-14T12:00:00.000Z",
			});

			const push1 = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(push1.ok, true);

			const pull1 = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(pull1.ok, true);

			const posB1 = storeB.listReadingPositions().find((p) => p.docSha256 === "sha256_textbook_cellbio");
			assert.equal(posB1?.pageNo, 201);
			assert.equal(posB1?.anchorText, "线粒体嵴的内膜折叠结构与ATP合酶");
			assert.ok(pull1.suggestions.some((s) => s.kind === "reading" && s.detail.includes("201")));

			// Phone A flips BACK to P.56 (newer timestamp, smaller page number)
			storeA.saveReadingPosition({
				docSha256: "sha256_textbook_cellbio",
				docId: "doc_cellbio_1",
				docTitle: "医学细胞生物学教材",
				courseId: "crs_cellbio",
				pageNo: 56,
				chapterIndex: 2,
				scrollRatio: 0.15,
				anchorText: "细胞膜流动镶嵌模型",
				updatedAt: "2026-12-14T12:10:00.000Z",
			});

			const push2 = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(push2.ok, true);

			const pull2 = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(pull2.ok, true);

			const posB2 = storeB.listReadingPositions().find((p) => p.docSha256 === "sha256_textbook_cellbio");
			assert.equal(posB2?.pageNo, 56, "Must honor latest user action (P.56), NOT max page (P.201)");
			assert.equal(posB2?.anchorText, "细胞膜流动镶嵌模型");
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("5. Network failures (401/507/offline) preserve pendingOutboxCount & recover cleanly; AES-256-GCM encryption hides plaintext", async () => {
		const dirA = makeTempDir("lh-fail-a-");
		const dirB = makeTempDir("lh-fail-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			// Direct crypto helper check
			const secretText = "医学细胞生物学机密学习记录_secret_phrase";
			const encrypted = encryptHandoffPayload(secretText, "my-strong-passphrase");
			assert.equal(encrypted.includes(secretText), false);
			assert.equal(encrypted.includes("医学细胞生物学"), false);
			assert.equal(decryptHandoffPayload(encrypted, "my-strong-passphrase"), secretText);
			assert.throws(() => decryptHandoffPayload(encrypted, "wrong-passphrase"));
			assert.throws(() => decryptHandoffPayload(encrypted));

			storeA.saveReadingPosition({
				docSha256: "sha256_encrypted_book",
				docTitle: "机密细胞生物学讲义",
				courseId: "crs_cellbio",
				pageNo: 88,
				anchorText: "氧化磷酸化敏感词",
				updatedAt: "2026-12-14T13:00:00.000Z",
			});
			assert.ok(storeA.countPendingOutboxEvents() >= 1);

			// 401 failure -> outbox NOT acked
			dav.failMode = "401";
			const r401 = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "student-e2ee-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(r401.ok, false);
			assert.ok(r401.errors.length > 0);
			assert.ok(r401.pendingOutboxCount > 0, "401 must keep pendingOutboxCount > 0");

			// 507 Insufficient Storage -> outbox NOT acked
			dav.failMode = "507";
			const r507 = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "student-e2ee-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(r507.ok, false);
			assert.ok(r507.errors.length > 0);
			assert.ok(r507.pendingOutboxCount > 0, "507 must keep pendingOutboxCount > 0");

			// Network exception -> outbox NOT acked
			dav.failMode = "network";
			const rNet = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "student-e2ee-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(rNet.ok, false);
			assert.ok(rNet.errors.length > 0);
			assert.ok(rNet.pendingOutboxCount > 0, "Network error must keep pendingOutboxCount > 0");

			// Server recovers -> encrypted push succeeds cleanly
			dav.failMode = null;
			const rRecovered = await syncHandoffWithWebDav({
				direction: "push",
				qdvlStore: storeA,
				rootDir: dirA,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "student-e2ee-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(rRecovered.ok, true, `Recovery errors: ${rRecovered.errors.join("; ")}`);
			assert.equal(rRecovered.pendingOutboxCount, 0);

			// Verify NONE of the remote files contain plaintext
			assert.ok(dav.files.size > 0);
			for (const [url, entry] of dav.files.entries()) {
				const rawText = entry.body.toString("utf8");
				assert.equal(rawText.includes("机密细胞生物学讲义"), false, `Plaintext leaked in ${url}`);
				assert.equal(rawText.includes("氧化磷酸化敏感词"), false, `Plaintext leaked in ${url}`);
				assert.equal(rawText.includes("app-password"), false, `Password leaked in ${url}`);
				assert.ok(rawText.includes('"aes-256-gcm"'), `Expected AES-256-GCM envelope in ${url}`);
			}

			// Tablet B pulls with wrong passphrase -> fails cleanly
			const rWrongPass = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "wrong-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(rWrongPass.ok, false);
			assert.ok(rWrongPass.errors.length > 0);

			// Tablet B pulls with correct passphrase -> decrypts and restores reading position
			const rDecrypt = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				encryptionPassphrase: "student-e2ee-passphrase",
				fetchImpl: dav.fetchImpl,
			});
			assert.equal(rDecrypt.ok, true, `Decrypt pull errors: ${rDecrypt.errors.join("; ")}`);
			const posB = storeB.listReadingPositions().find((p) => p.docSha256 === "sha256_encrypted_book");
			assert.equal(posB?.pageNo, 88);
			assert.equal(posB?.anchorText, "氧化磷酸化敏感词");
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("6. Legacy .22 compatibility: pulling from a WebDAV server with no handoff/v1/ returns 0 errors and zero writes", async () => {
		const dirB = makeTempDir("lh-legacy-b-");
		const storeB = new QdvlStore(dirB);
		const dav = createMockWebDavServer();

		try {
			// Populate legacy index.json only (no handoff/v1/)
			const legacyIndexUrl = `${DAV_SETTINGS.baseUrl}${DAV_SETTINGS.remotePath}/index.json`;
			const legacyPayload = JSON.stringify({ schemaVersion: 1, items: {}, updatedAt: "2026-12-01T00:00:00.000Z" });
			dav.files.set(legacyIndexUrl, { body: Buffer.from(legacyPayload, "utf8"), etag: '"legacy1"' });

			const report = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore: storeB,
				rootDir: dirB,
				settingsOverride: DAV_SETTINGS,
				authOverride: DAV_AUTH,
				fetchImpl: dav.fetchImpl,
			});

			assert.equal(report.ok, true);
			assert.equal(report.errors.length, 0);
			assert.equal(report.pulledEvents, 0);
			assert.equal(report.downloadedBanks, 0);
			assert.equal(report.suggestions.length, 0);

			// ZERO write operations (no PUT, MKCOL, DELETE)
			const writes = dav.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD" && r.method !== "OPTIONS");
			assert.equal(writes.length, 0, `Expected zero writes on legacy pull, got: ${JSON.stringify(writes)}`);
			assert.equal(dav.files.get(legacyIndexUrl)?.body.toString("utf8"), legacyPayload);
		} finally {
			storeB.close();
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});
});
