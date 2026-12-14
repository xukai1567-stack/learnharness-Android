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
});
