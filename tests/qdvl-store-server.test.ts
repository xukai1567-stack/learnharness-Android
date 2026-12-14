import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { QdvlStore } from "../src/store/qdvl.ts";
import {
	confirmQdvlImport,
	exportQdvlBundle,
	findQdvlEvidenceForQuestion,
	importQdvlBundle,
	listQdvlQuestions,
	pinQdvlEvidence,
	previewQdvlImport,
	saveQdvlCheckpoint,
	submitQdvlAttempt,
	upsertQdvlDecision,
} from "../src/server/qdvl.ts";
import { LibraryManager } from "../src/server/library/manager.ts";

function makeTempDir(prefix = "qdvl-store-server-"): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSyntheticBank(count: number): {
	questionMarkdown: string;
	schoolAnswerMarkdown: string;
	reviewAnswerMarkdown: string;
} {
	const qLines: string[] = ["# Section 1: Cell Biology MCQ"];
	const sLines: string[] = ["# Section 1: Cell Biology MCQ"];
	const rLines: string[] = ["# Section 1: Cell Biology MCQ"];

	for (let i = 1; i <= count; i++) {
		qLines.push(
			`${i}. Which structure of mitochondria forms the cristae (Question #${i})?`,
			`A. Outer mitochondrial membrane`,
			`B. Inner mitochondrial membrane`,
			`C. Mitochondrial matrix`,
			`D. Intermembrane space`,
			"",
		);
		if (i === 5) {
			// Conflict between school key and personal review -> needs_review
			sLines.push(`${i}. A`);
			rLines.push(`${i}. B (Personal review: cristae are folds of inner membrane)`);
		} else if (i === 6) {
			// Missing key -> practice_only
		} else {
			sLines.push(`${i}. B`);
		}
	}

	return {
		questionMarkdown: qLines.join("\n"),
		schoolAnswerMarkdown: sLines.join("\n"),
		reviewAnswerMarkdown: rLines.join("\n"),
	};
}

describe("QDVL Store + Server Service", () => {
	it("imports 202 questions atomically into separate qdvl.sqlite and auto-confirms ONLY gradable questions", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			assert.equal(fs.existsSync(path.join(dir, "qdvl.sqlite")), true);

			const bank = buildSyntheticBank(202);
			const preview = previewQdvlImport({
				...bank,
				declaredCount: 202,
			});
			assert.equal(preview.questions.length, 202);
			assert.equal(preview.counts.total, 202);
			assert.equal(preview.counts.gradable, 200);
			assert.equal(preview.counts.needsReview, 1);
			assert.equal(preview.counts.practiceOnly, 1);

			const confirmed = confirmQdvlImport(
				{
					courseId: "crs_cellbio",
					title: "Cell Biology Final Bank",
					preview,
				},
				store,
			);
			assert.equal(confirmed.importedCount, 202);

			const listed = listQdvlQuestions({ courseId: "crs_cellbio" }, store);
			assert.equal(listed.questions.length, 202);
			assert.equal(listed.recommendedQueueIds.length, 202);

			const q1 = listed.questions.find((q) => q.originalNo === "1")!;
			assert.equal(q1.status, "gradable");
			assert.ok(q1.decision, "gradable question should have auto-confirmed decision");
			assert.deepEqual(q1.decision?.optionIds, ["opt_B"]);

			const q5 = listed.questions.find((q) => q.originalNo === "5")!;
			assert.equal(q5.status, "needs_review");
			assert.equal(q5.decision, null, "conflicting needs_review question must NEVER be auto-confirmed");

			const q6 = listed.questions.find((q) => q.originalNo === "6")!;
			assert.equal(q6.status, "practice_only");
			assert.equal(q6.decision, null, "practice_only question must NEVER be auto-confirmed");
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deduplicates attempts idempotently by eventId without double-counting mastery", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			const bank = buildSyntheticBank(3);
			const { workspace } = confirmQdvlImport(
				{ courseId: "crs_cellbio", ...bank },
				store,
			);
			const q1 = store.listQuestions(workspace.id)[0]!;

			const first = submitQdvlAttempt(
				{
					eventId: "evt_unique_001",
					questionId: q1.id,
					choiceIds: ["opt_B"],
					hintLevel: 0,
					confidence: "sure",
					activeMs: 4200,
					createdAt: "2026-12-14T10:00:00.000Z",
				},
				store,
			);
			assert.equal(first.deduplicated, false);
			assert.equal(first.attempt.isCorrect, true);
			assert.equal(first.mastery.correctStreak, 1);

			// Submit the exact same eventId again (e.g. network retry / double click)
			const duplicate = submitQdvlAttempt(
				{
					eventId: "evt_unique_001",
					questionId: q1.id,
					choiceIds: ["opt_B"],
					hintLevel: 0,
					confidence: "sure",
					activeMs: 4200,
					createdAt: "2026-12-14T10:00:05.000Z",
				},
				store,
			);
			assert.equal(duplicate.deduplicated, true);
			assert.deepEqual(duplicate.attempt, first.attempt);
			assert.equal(duplicate.mastery.correctStreak, 1, "streak must NOT be double-counted");
			assert.equal(store.listAttempts(q1.id).length, 1);
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves historical attempts when overriding a question decision", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			const bank = buildSyntheticBank(6);
			const { workspace } = confirmQdvlImport(
				{ courseId: "crs_cellbio", ...bank },
				store,
			);
			const q5 = store.listQuestions(workspace.id).find((q) => q.originalNo === "5")!;
			assert.equal(q5.status, "needs_review");

			// Submit an ungraded attempt while needs_review
			const before = submitQdvlAttempt(
				{
					eventId: "evt_q5_before",
					questionId: q5.id,
					choiceIds: ["opt_B"],
					createdAt: "2026-12-14T10:00:00.000Z",
				},
				store,
			);
			assert.equal(before.attempt.gradable, false);
			assert.equal(before.attempt.isCorrect, null);

			// Adopt personal review answer (opt_B)
			const res1 = upsertQdvlDecision(
				q5.id,
				{ policy: "personal_review", optionIds: ["opt_B"], rationale: "Cristae are inner membrane folds" },
				store,
			);
			assert.equal(res1.previousDecision, null);
			assert.equal(res1.affectedAttemptsCount, 1);
			assert.equal(res1.status, "gradable");

			// Submit a graded attempt under the new decision
			const after = submitQdvlAttempt(
				{
					eventId: "evt_q5_after",
					questionId: q5.id,
					choiceIds: ["opt_B"],
					createdAt: "2026-12-14T10:05:00.000Z",
				},
				store,
			);
			assert.equal(after.attempt.gradable, true);
			assert.equal(after.attempt.isCorrect, true);
			assert.equal(after.attempt.decisionId, res1.decision.id);

			// Override to practice_only and ensure both historical attempts remain intact
			const res2 = upsertQdvlDecision(q5.id, { policy: "practice_only" }, store);
			assert.equal(res2.previousDecision?.id, res1.decision.id);
			assert.equal(res2.affectedAttemptsCount, 2);
			assert.equal(res2.status, "practice_only");
			assert.equal(store.listAttempts(q5.id).length, 2);
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("retrieves Chinese textbook figures for English stems, excludes question-bank docs, and survives fig:1 -> fig:2 re-indexing via figureRelPath", () => {
		const dir = makeTempDir();
		const mgr = new LibraryManager({ rootDir: dir });
		const store = new QdvlStore(dir);
		try {
			const course = mgr.store.createCourse({ id: "crs_bio", name: "细胞生物学" });

			// 1. Create a real textbook document in the course
			const textbook = mgr.store.createDocument({
				id: "doc_textbook",
				courseId: course.id,
				title: "细胞生物学（第5版）教材",
				originalFilename: "cell_biology_5th.pdf",
				mimeType: "application/pdf",
				sizeBytes: 1024,
				sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				originalRelPath: "originals/cell_biology_5th.pdf",
			});

			mgr.store.replaceDocumentIndex(textbook.id, {
				provider: "mineru",
				cacheKey: "v1",
				parsedDirRelPath: "parsed/doc_textbook",
				markdownRelPath: "parsed/doc_textbook/full.md",
				contentListRelPath: null,
				pageCount: 2,
				chapters: [
					{
						id: "ch_1",
						docId: textbook.id,
						idx: 0,
						level: 1,
						title: "第七章 线粒体与叶绿体",
						pageStart: 1,
						pageEnd: 2,
						charStart: 0,
						charEnd: 200,
					},
				],
				pages: [
					{
						docId: textbook.id,
						pageNo: 1,
						textContent: "线粒体由外膜和内膜组成，内膜向内折叠形成嵴（cristae），其上分布着ATP合酶。",
						mdStart: 0,
						mdEnd: 100,
						hasImages: true,
						hasTables: false,
					},
					{
						docId: textbook.id,
						pageNo: 2,
						textContent: "高尔基体负责蛋白质的修饰与分选。",
						mdStart: 101,
						mdEnd: 200,
						hasImages: false,
						hasTables: false,
					},
				],
				figures: [
					{
						id: "fig:1",
						docId: textbook.id,
						pageNo: 1,
						kind: "image",
						caption: "图7-2 线粒体内膜与嵴结构示意图",
						relPath: "images/mito_cristae_fig7_2.png",
						mimeType: "image/png",
						bbox: null,
					},
				],
			});

			// 2. Create a question-bank document in the SAME course (must be excluded by whitelist!)
			const qbankDoc = mgr.store.createDocument({
				id: "doc_qbank",
				courseId: course.id,
				title: "细胞生物学复习题库及参考答案",
				originalFilename: "cell_bio_question_bank.pdf",
				mimeType: "application/pdf",
				sizeBytes: 512,
				sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				originalRelPath: "originals/cell_bio_question_bank.pdf",
			});
			mgr.store.replaceDocumentIndex(qbankDoc.id, {
				provider: "native",
				cacheKey: "v1",
				parsedDirRelPath: "parsed/doc_qbank",
				markdownRelPath: null,
				contentListRelPath: null,
				pageCount: 1,
				chapters: [],
				pages: [
					{
						docId: qbankDoc.id,
						pageNo: 1,
						textContent: "Which structure of mitochondria forms the cristae? Answer: B.",
						mdStart: 0,
						mdEnd: 60,
						hasImages: true,
						hasTables: false,
					},
				],
				figures: [
					{
						id: "fig:q1",
						docId: qbankDoc.id,
						pageNo: 1,
						kind: "image",
						caption: "cristae question screenshot",
						relPath: "images/qbank_shot.png",
						mimeType: "image/png",
						bbox: null,
					},
				],
			});

			// 3. Import English stem question
			const { workspace } = confirmQdvlImport(
				{
					courseId: course.id,
					questionMarkdown: [
						"1. Which structure of mitochondria forms the cristae?",
						"A. Outer membrane",
						"B. Inner membrane",
						"C. Ribosome",
						"D. Lysosome",
					].join("\n"),
					schoolAnswerMarkdown: "1. B",
				},
				store,
			);
			const q1 = store.listQuestions(workspace.id)[0]!;

			// 4. Bilingual retrieval: English stem -> Chinese caption figure, excluding qbank doc
			const ev1 = findQdvlEvidenceForQuestion(course.id, q1.id, { mgr, store });
			assert.ok(ev1.candidates.length > 0, "should find Chinese textbook figure for English stem");
			assert.equal(
				ev1.candidates.some((c) => c.docId === qbankDoc.id),
				false,
				"question bank document must be excluded by course whitelist",
			);
			const top = ev1.candidates[0]!;
			assert.equal(top.docId, textbook.id);
			assert.equal(top.figureRelPath, "images/mito_cristae_fig7_2.png");
			assert.equal(top.sourceLabel, "教材原图");
			assert.equal(ev1.courseDocuments.length, 1);
			assert.equal(ev1.courseDocuments[0]!.id, textbook.id);

			// 5. Pin the figure by docSha256 + figureRelPath
			const pinned = pinQdvlEvidence(
				{
					questionId: q1.id,
					docId: textbook.id,
					locatorKind: "figure",
					figureRelPath: "images/mito_cristae_fig7_2.png",
					pageNo: 1,
					caption: "图7-2 线粒体内膜与嵴结构示意图",
				},
				{ mgr, store },
			);
			assert.equal(pinned.docSha256, textbook.sha256);

			// 6. Simulate textbook re-index where fig:1 becomes fig:2 (another figure inserted before it)
			mgr.store.replaceDocumentIndex(textbook.id, {
				provider: "mineru",
				cacheKey: "v2",
				parsedDirRelPath: "parsed/doc_textbook",
				markdownRelPath: "parsed/doc_textbook/full.md",
				contentListRelPath: null,
				pageCount: 2,
				chapters: [
					{
						id: "ch_1_v2",
						docId: textbook.id,
						idx: 0,
						level: 1,
						title: "第七章 线粒体与叶绿体",
						pageStart: 1,
						pageEnd: 2,
						charStart: 0,
						charEnd: 200,
					},
				],
				pages: [
					{
						docId: textbook.id,
						pageNo: 1,
						textContent: "线粒体由外膜和内膜组成，内膜向内折叠形成嵴（cristae）。",
						mdStart: 0,
						mdEnd: 100,
						hasImages: true,
						hasTables: false,
					},
				],
				figures: [
					{
						id: "fig:1",
						docId: textbook.id,
						pageNo: 1,
						kind: "image",
						caption: "图7-1 细胞总览图",
						relPath: "images/cell_overview.png",
						mimeType: "image/png",
						bbox: null,
					},
					{
						id: "fig:2",
						docId: textbook.id,
						pageNo: 1,
						kind: "image",
						caption: "图7-2 线粒体内膜与嵴结构示意图",
						relPath: "images/mito_cristae_fig7_2.png",
						mimeType: "image/png",
						bbox: null,
					},
				],
			});

			const evAfterReindex = findQdvlEvidenceForQuestion(course.id, q1.id, { mgr, store });
			assert.equal(evAfterReindex.unavailablePinnedLinks.length, 0);
			const pinnedResolved = evAfterReindex.candidates[0]!;
			assert.equal(pinnedResolved.pinned, true);
			assert.equal(pinnedResolved.figureId, "fig:2", "should resolve to new fig:2 via stable figureRelPath");
			assert.equal(pinnedResolved.figureRelPath, "images/mito_cristae_fig7_2.png");

			// 7. Simulate deleting textbook -> pinned link marked unavailable, no crash
			mgr.store.deleteDocument(textbook.id);
			const evAfterDelete = findQdvlEvidenceForQuestion(course.id, q1.id, { mgr, store });
			assert.equal(evAfterDelete.unavailablePinnedLinks.length, 1);
			assert.equal(evAfterDelete.unavailablePinnedLinks[0]!.linkId, pinned.id);
		} finally {
			store.close();
			mgr.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("persists checkpoints and roundtrips JSON export/import bundles across workspaces", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			const bank = buildSyntheticBank(6);
			const { workspace: ws1 } = confirmQdvlImport(
				{ courseId: "crs_source", ...bank },
				store,
			);
			const questions1 = store.listQuestions(ws1.id);
			const q1 = questions1[0]!;
			const q5 = questions1.find((q) => q.originalNo === "5")!;

			upsertQdvlDecision(q5.id, { policy: "personal_review", optionIds: ["opt_B"] }, store);
			submitQdvlAttempt(
				{
					eventId: "evt_export_1",
					questionId: q1.id,
					choiceIds: ["opt_A"],
					errorTag: "concept",
					createdAt: "2026-12-14T09:00:00.000Z",
				},
				store,
			);
			store.pinEvidenceLink(ws1.id, q1.id, {
				docSha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
				docTitle: "Cell Bio",
				locatorKind: "figure",
				figureRelPath: "images/fig_cristae.png",
				pageNo: 42,
				caption: "Cristae",
				sourceLabel: "教材原图",
			});
			const savedCp = saveQdvlCheckpoint(
				{
					workspaceId: ws1.id,
					currentQuestionId: q5.id,
					mode: "visual_first",
					step: "recall",
					masked: true,
					hintLevel: 1,
					draftChoiceIds: ["opt_B"],
					draftNote: "inner membrane",
				},
				store,
			);
			assert.equal(savedCp.checkpoint.currentQuestionId, q5.id);
			assert.equal(savedCp.checkpoint.masked, true);

			// Export bundle
			const bundle = exportQdvlBundle({ workspaceId: ws1.id, courseId: "crs_source" }, store);
			assert.equal(bundle.schemaVersion, 1);
			assert.equal(bundle.questions.length, 6);
			assert.equal(bundle.attempts.length, 1);
			assert.equal(bundle.pinnedEvidence.length, 1);
			assert.equal(bundle.pinnedEvidence[0]!.questionFingerprint, q1.fingerprint);
			assert.equal(bundle.checkpoint?.currentQuestionId, q5.id);

			// Import bundle into a completely fresh workspace/course
			const imported = importQdvlBundle({ courseId: "crs_restored", bundle }, store);
			assert.equal(imported.restoredQuestions, 6);
			assert.equal(imported.restoredAttempts, 1);
			assert.equal(imported.restoredPinnedEvidence, 1);
			assert.equal(imported.restoredCheckpoint, true);

			const ws2 = imported.workspace;
			const questions2 = store.listQuestions(ws2.id);
			assert.equal(questions2.length, 6);

			const q1Restored = questions2.find((q) => q.fingerprint === q1.fingerprint)!;
			const q5Restored = questions2.find((q) => q.fingerprint === q5.fingerprint)!;

			assert.equal(q1Restored.mastery?.wrongCount, 1);
			assert.equal(q1Restored.mastery?.lastErrorTag, "concept");
			assert.equal(q5Restored.status, "gradable");
			assert.deepEqual(q5Restored.decision?.optionIds, ["opt_B"]);

			const pinned2 = store.listPinnedEvidence(ws2.id, q1Restored.id);
			assert.equal(pinned2.length, 1);
			assert.equal(pinned2[0]!.figureRelPath, "images/fig_cristae.png");

			const cp2 = store.getCheckpoint(ws2.id);
			assert.equal(cp2?.currentQuestionId, q5Restored.id);
			assert.equal(cp2?.masked, true);
			assert.equal(cp2?.draftNote, "inner membrane");
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("unifies course workspace so importing by courseId and querying by { courseId, examId } returns all 202 questions, with legacy fallback", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			const bank = buildSyntheticBank(202);
			const confirmed = confirmQdvlImport(
				{
					courseId: "crs_cellbio_unified",
					title: "Medical Cell Biology 202",
					...bank,
					declaredCount: 202,
				},
				store,
			);
			assert.equal(confirmed.importedCount, 202);
			assert.equal(confirmed.workspace.examId, null);

			// Querying WITH an examId MUST resolve to the unified course-level workspace and return all 202 questions!
			const listedWithExam = listQdvlQuestions(
				{ courseId: "crs_cellbio_unified", examId: "exam_final_2026" },
				store,
			);
			assert.equal(listedWithExam.workspace?.id, confirmed.workspace.id);
			assert.equal(listedWithExam.questions.length, 202);
			assert.equal(listedWithExam.recommendedQueueIds.length, 202);

			// Legacy DB fallback: simulate a pre-unification workspace with (courseId, examId) holding questions
			// while no course-level workspace has questions.
			const legacyWsId = "qws_legacy_exam";
			const now = "2026-12-10T00:00:00.000Z";
			// Directly seed a legacy exam-scoped workspace via SQLite
			const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
			db.prepare(
				`INSERT INTO qdvl_workspaces (id, course_id, exam_id, title, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			).run(legacyWsId, "crs_legacy", "exam_old_1", "Legacy Exam Bank", now, now);
			const smallBank = buildSyntheticBank(5);
			const legacyConfirm = confirmQdvlImport(
				{ workspaceId: legacyWsId, ...smallBank },
				store,
			);
			assert.equal(legacyConfirm.importedCount, 5);

			const legacyListed = listQdvlQuestions(
				{ courseId: "crs_legacy", examId: "exam_old_1" },
				store,
			);
			assert.equal(legacyListed.workspace?.id, legacyWsId);
			assert.equal(legacyListed.questions.length, 5);
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prevents old JSON bundle from regressing checkpoint (Q93 -> Q87) while still merging missing attempts", () => {
		const dir = makeTempDir();
		const store = new QdvlStore(dir);
		try {
			const bank = buildSyntheticBank(100);
			const { workspace } = confirmQdvlImport(
				{ courseId: "crs_antiregress", ...bank },
				store,
			);
			const questions = store.listQuestions(workspace.id);
			const q87 = questions.find((q) => q.originalNo === "87")!;
			const q93 = questions.find((q) => q.originalNo === "93")!;
			const q10 = questions.find((q) => q.originalNo === "10")!;

			// Step 1: Save checkpoint at Q87 (revision 1) and export old bundle
			const cp87 = saveQdvlCheckpoint(
				{
					workspaceId: workspace.id,
					currentQuestionId: q87.id,
					mode: "visual_first",
					step: "recall",
					masked: true,
					hintLevel: 0,
					draftChoiceIds: [],
					draftNote: "paused at Q87",
					updatedAt: "2026-12-14T08:00:00.000Z",
				},
				store,
			);
			assert.equal(cp87.checkpoint.revision, 1);
			assert.ok(cp87.checkpoint.deviceId);

			const oldBundle = exportQdvlBundle({ workspaceId: workspace.id, courseId: "crs_antiregress" }, store);
			// Add an extra attempt into the old bundle that local doesn't have yet
			oldBundle.attempts.push({
				eventId: "evt_from_old_bundle_q10",
				workspaceId: workspace.id,
				questionId: q10.id,
				choiceIds: ["opt_B"],
				isCorrect: true,
				gradable: true,
				hintLevel: 0,
				createdAt: "2026-12-14T07:55:00.000Z",
			});

			// Step 2: Advance local checkpoint to Q93 (revision 2, newer timestamp)
			const cp93 = saveQdvlCheckpoint(
				{
					workspaceId: workspace.id,
					currentQuestionId: q93.id,
					mode: "visual_first",
					step: "answer",
					masked: false,
					hintLevel: 1,
					draftChoiceIds: ["opt_B"],
					draftNote: "already at Q93",
					updatedAt: "2026-12-14T09:30:00.000Z",
				},
				store,
			);
			assert.equal(cp93.checkpoint.revision, 2);

			// Step 3: Re-import old Q87 bundle -> MUST keep Q93 and report checkpointKeptLocal: true
			const reimported = importQdvlBundle(
				{ courseId: "crs_antiregress", bundle: oldBundle },
				store,
			);
			assert.equal(reimported.checkpointKeptLocal, true);
			assert.equal(reimported.restoredCheckpoint, false);
			assert.ok(reimported.checkpointConflict);
			assert.equal(reimported.checkpointConflict?.localQuestionId, q93.id);
			assert.equal(reimported.checkpointConflict?.incomingQuestionId, q87.id);
			assert.equal(reimported.restoredAttempts, 1, "missing attempts from old bundle should still merge");

			const cpAfter = store.getCheckpoint(workspace.id)!;
			assert.equal(cpAfter.currentQuestionId, q93.id, "local Q93 checkpoint must NOT regress to Q87");
			assert.equal(cpAfter.draftNote, "already at Q93");
			assert.equal(store.listAttempts(q10.id).length, 1);

			// Step 4: Explicit overwriteCheckpoint: true overrides local checkpoint
			const forced = importQdvlBundle(
				{ courseId: "crs_antiregress", bundle: oldBundle, overwriteCheckpoint: true },
				store,
			);
			assert.equal(forced.checkpointKeptLocal, false);
			assert.equal(forced.restoredCheckpoint, true);
			assert.equal(store.getCheckpoint(workspace.id)?.currentQuestionId, q87.id);
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("atomically enqueues outbox events, tracks peer cursors, acks outbox, and applies remote handoff events idempotently without echo", () => {
		const dirA = makeTempDir("qdvl-dev-a-");
		const dirB = makeTempDir("qdvl-dev-b-");
		const storeA = new QdvlStore(dirA);
		const storeB = new QdvlStore(dirB);
		try {
			const devA = storeA.getSyncDeviceInfo();
			const devB = storeB.getSyncDeviceInfo();
			assert.ok(devA.deviceId.startsWith("dev_"));
			assert.ok(devB.deviceId.startsWith("dev_"));
			assert.notEqual(devA.deviceId, devB.deviceId);

			const bank = buildSyntheticBank(10);
			const wsA = confirmQdvlImport({ courseId: "crs_handoff", ...bank }, storeA).workspace;
			const wsB = confirmQdvlImport({ courseId: "crs_handoff", ...bank }, storeB).workspace;
			const q1A = storeA.listQuestions(wsA.id)[0]!;
			const q5A = storeA.listQuestions(wsA.id).find((q) => q.originalNo === "5")!;
			const q1B = storeB.listQuestions(wsB.id)[0]!;
			const q5B = storeB.listQuestions(wsB.id).find((q) => q.originalNo === "5")!;

			// Mutations on Device A atomically enqueue outbox rows
			storeA.submitAttempt({
				eventId: "evt_a_q1_1",
				questionId: q1A.id,
				choiceIds: ["opt_B"],
				createdAt: "2026-12-14T10:00:00.000Z",
			});
			storeA.upsertDecision(q5A.id, { policy: "personal_review", optionIds: ["opt_B"] });
			storeA.pinEvidenceLink(wsA.id, q1A.id, {
				docSha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
				docTitle: "Cell Bio Textbook",
				locatorKind: "page",
				pageNo: 12,
				caption: "Mitochondria page",
				sourceLabel: "教材原页",
			});
			storeA.saveCheckpoint({
				workspaceId: wsA.id,
				currentQuestionId: q5A.id,
				mode: "visual_first",
				step: "recall",
				masked: true,
				hintLevel: 0,
				draftChoiceIds: [],
				draftNote: "from A",
				updatedAt: "2026-12-14T10:01:00.000Z",
			});
			storeA.saveReadingPosition({
				docSha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
				docTitle: "Cell Bio Textbook",
				courseId: "crs_handoff",
				pageNo: 201,
				anchorText: "Mitochondrial cristae",
				updatedAt: "2026-12-14T10:02:00.000Z",
			});

			assert.equal(storeA.countPendingOutboxEvents(), 5);
			const pendingA = storeA.listPendingOutboxEvents();
			assert.equal(pendingA.length, 5);
			assert.deepEqual(
				pendingA.map((e) => e.kind),
				["attempt", "decision", "evidence_pin", "checkpoint", "reading_pos"],
			);

			// Apply all 5 events from A onto Device B
			assert.equal(storeB.countPendingOutboxEvents(), 0);
			for (const evt of pendingA) {
				const res = storeB.applyRemoteHandoffEvent({
					eventId: evt.eventId,
					kind: evt.kind,
					payload: evt.payload,
					deviceId: devA.deviceId,
					deviceLabel: devA.deviceLabel,
				});
				assert.equal(res.applied, true);
			}
			// Remote events MUST NOT echo back into Device B's outbox!
			assert.equal(storeB.countPendingOutboxEvents(), 0);

			// Verify mastery recalculated on B, decision synced, pinned evidence synced, checkpoint synced, reading pos synced
			const q1BAfter = storeB.getQuestion(q1B.id)!;
			assert.equal(q1BAfter.mastery?.correctStreak, 1);
			const q5BAfter = storeB.getQuestion(q5B.id)!;
			assert.equal(q5BAfter.status, "gradable");
			assert.deepEqual(q5BAfter.decision?.optionIds, ["opt_B"]);
			assert.equal(storeB.listPinnedEvidence(wsB.id, q1B.id).length, 1);
			assert.equal(storeB.getCheckpoint(wsB.id)?.currentQuestionId, q5B.id);
			assert.equal(storeB.listReadingPositions("crs_handoff")[0]?.pageNo, 201);

			// Re-applying the exact same events is idempotent (applied: false, no duplicate attempts)
			for (const evt of pendingA) {
				const dup = storeB.applyRemoteHandoffEvent({
					eventId: evt.eventId,
					kind: evt.kind,
					payload: evt.payload,
					deviceId: devA.deviceId,
					deviceLabel: devA.deviceLabel,
				});
				assert.equal(dup.applied, false);
			}
			assert.equal(storeB.listAttempts(q1B.id).length, 1);

			// Peer cursor & outbox ack
			const maxSeq = pendingA[pendingA.length - 1]!.seq;
			storeB.setPeerCursor(devA.deviceId, maxSeq, devA.deviceLabel);
			assert.equal(storeB.getPeerCursor(devA.deviceId), maxSeq);

			storeA.markOutboxAcked(maxSeq);
			assert.equal(storeA.countPendingOutboxEvents(), 0);
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		}
	});

	it("persists reading positions in qdvl.sqlite across restarts and filters by courseId", () => {
		const dir = makeTempDir("qdvl-reading-");
		let store = new QdvlStore(dir);
		try {
			const saved1 = store.saveReadingPosition({
				docSha256: "1111111111111111111111111111111111111111111111111111111111111111",
				docId: "doc_1",
				docTitle: "Cell Biology 5th",
				courseId: "crs_bio",
				pageNo: 201,
				chapterIndex: 7,
				scrollRatio: 0.42,
				anchorText: "内膜向内折叠形成嵴",
				updatedAt: "2026-12-14T11:00:00.000Z",
			});
			assert.equal(saved1.pageNo, 201);
			assert.ok(saved1.deviceId);

			store.saveReadingPosition({
				docSha256: "2222222222222222222222222222222222222222222222222222222222222222",
				docTitle: "Linear Algebra",
				courseId: "crs_math",
				pageNo: 45,
				updatedAt: "2026-12-14T11:05:00.000Z",
			});

			// Close and reopen store to verify SQLite persistence
			store.close();
			store = new QdvlStore(dir);

			const bioPositions = store.listReadingPositions("crs_bio");
			assert.equal(bioPositions.length, 1);
			assert.equal(bioPositions[0]!.pageNo, 201);
			assert.equal(bioPositions[0]!.chapterIndex, 7);
			assert.equal(bioPositions[0]!.scrollRatio, 0.42);
			assert.equal(bioPositions[0]!.anchorText, "内膜向内折叠形成嵴");

			const allPositions = store.listReadingPositions();
			assert.equal(allPositions.length, 2);
			assert.equal(allPositions[0]!.courseId, "crs_math");
		} finally {
			store.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
