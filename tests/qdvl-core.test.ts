import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	BILINGUAL_TERM_ALIASES,
	buildQdvlImportPreview,
	computeStableFingerprint,
	extractBilingualQueryGroups,
	gradeQdvlAttempt,
	parseIndependentAnswerSheet,
	parseMarkdownQuestionBank,
	projectMasteryFromAttempts,
	rankStudyQueue,
	scoreAndRankEvidenceCandidates,
	type QdvlAttempt,
	type QdvlDecision,
	type QdvlQuestionRecord,
} from "../src/core/index.ts";

describe("QDVL core parser & import preview", () => {
	it("parses a 202-question synthetic bank with exact count, 0 silent drops, LaTeX & NOT/EXCEPT preserved", () => {
		const qLines: string[] = ["# Part I: Multiple Choice"];
		const aLines: string[] = ["# Part I: Multiple Choice"];
		const letters = ["A", "B", "C", "D", "E"] as const;

		// 180 MCQs (1..180)
		for (let i = 1; i <= 180; i++) {
			const ans = letters[(i - 1) % 5]!;
			const stem =
				i === 1
					? "Which of the following is NOT true about $\\Delta G^0$ in mitochondria?"
					: i === 2
						? "All of the following EXCEPT which structure belong to the endomembrane system?"
						: `Question ${i}: Identify the organelle property #${i} with formula $E = mc^2$.`;
			qLines.push(`${i}. ${stem}`);
			qLines.push(`A. Option A for Q${i}`);
			qLines.push(`B. Option B for Q${i}`);
			qLines.push(`C. Option C for Q${i}`);
			qLines.push(`D. Option D for Q${i}`);
			qLines.push(`E. Option E for Q${i}`);
			qLines.push("");
			aLines.push(`${i}. ${ans} — Rationale for Q${i}`);
		}

		// 22 True/False questions (181..202)
		qLines.push("# Part II: True or False");
		aLines.push("# Part II: True or False");
		const tfKeys = ["True", "False", "T", "F", "√", "×", "对", "错"] as const;
		for (let i = 181; i <= 202; i++) {
			const key = tfKeys[(i - 181) % tfKeys.length]!;
			qLines.push(`${i}. Statement ${i} about cristae and ATP synthase. (T/F)`);
			qLines.push("");
			aLines.push(`${i}. ${key}`);
		}

		const preview = buildQdvlImportPreview({
			questionMarkdown: qLines.join("\n"),
			schoolAnswerMarkdown: aLines.join("\n"),
			declaredCount: 202,
		});

		assert.equal(preview.questions.length, 202);
		assert.equal(preview.counts.total, 202);
		assert.equal(preview.counts.gradable, 202);
		assert.equal(preview.counts.needsReview, 0);
		assert.equal(preview.counts.practiceOnly, 0);
		assert.equal(preview.counts.unparsed, 0);
		assert.equal(preview.anomalies.length, 0);
		assert.equal(preview.declaredCount, 202);

		// Verify LaTeX, NOT/EXCEPT, line numbers, and stable option IDs
		const q1 = preview.questions[0]!;
		assert.ok(q1.stem.includes("NOT"));
		assert.ok(q1.stem.includes("$\\Delta G^0$"));
		assert.equal(q1.lineStart, 2);
		assert.ok(q1.lineEnd > q1.lineStart);
		assert.equal(q1.type, "mcq");
		assert.deepEqual(
			q1.options.map((o) => o.id),
			["opt_A", "opt_B", "opt_C", "opt_D", "opt_E"],
		);
		assert.equal(q1.claims[0]?.optionIds[0], "opt_A");

		const q2 = preview.questions[1]!;
		assert.ok(q2.stem.includes("EXCEPT"));

		// Verify True/False mapping across True/False/T/F/√/×/对/错
		const q181 = preview.questions[180]!;
		assert.equal(q181.type, "true_false");
		assert.deepEqual(
			q181.options.map((o) => o.id),
			["opt_T", "opt_F"],
		);
		assert.deepEqual(q181.claims[0]?.optionIds, ["opt_T"]);

		const q186 = preview.questions[185]!; // × -> opt_F
		assert.deepEqual(q186.claims[0]?.optionIds, ["opt_F"]);

		const q187 = preview.questions[186]!; // 对 -> opt_T
		assert.deepEqual(q187.claims[0]?.optionIds, ["opt_T"]);

		const q188 = preview.questions[187]!; // 错 -> opt_F
		assert.deepEqual(q188.claims[0]?.optionIds, ["opt_F"]);

		// Declared count mismatch triggers count_mismatch anomaly
		const mismatchPreview = buildQdvlImportPreview({
			questionMarkdown: qLines.join("\n"),
			schoolAnswerMarkdown: aLines.join("\n"),
			declaredCount: 205,
		});
		assert.ok(
			mismatchPreview.anomalies.some((a) => a.kind === "count_mismatch"),
		);
	});

	it("isolates gaps, duplicates, few options, out-of-range keys, multi-answers, conflicts, and unparsed blocks without shifting answers", () => {
		const questionMarkdown = [
			"Unnumbered broken stem?",
			"A. Orphan option A",
			"B. Orphan option B",
			"",
			"1. Clean question one?",
			"A. Alpha",
			"B. Beta",
			"C. Gamma",
			"D. Delta",
			"",
			"2. Clean question two?",
			"A. One",
			"B. Two",
			"C. Three",
			"D. Four",
			"",
			// Gap: #3 is missing!
			"4. Question four after gap?",
			"A. First",
			"B. Second",
			"C. Third",
			"D. Fourth",
			"",
			"5. Duplicate five (first copy)?",
			"A. X",
			"B. Y",
			"",
			"5. Duplicate five (second copy)?",
			"A. X",
			"B. Y",
			"",
			"6. Few options question?",
			"A. Only one option",
			"",
			"7. Out-of-range key question?",
			"A. One",
			"B. Two",
			"C. Three",
			"D. Four",
			"",
			"8. Multi-answer question?",
			"A. One",
			"B. Two",
			"C. Three",
			"D. Four",
			"",
			"9. Conflict question?",
			"A. Cristae",
			"B. Matrix",
			"C. Outer membrane",
			"D. Intermembrane space",
			"",
			"10. Missing key question?",
			"A. Red",
			"B. Blue",
		].join("\n");

		const schoolAnswerMarkdown = [
			"1. B",
			"2. C",
			"3. A", // Answer for missing Q3 — must NOT shift onto Q4!
			"4. D",
			"5. A",
			"6. A",
			"7. E", // Out of range (only A-D)
			"8. A, C", // Multiple answers
			"9. A — School key says Cristae",
		].join("\n");

		const reviewAnswerMarkdown = [
			"9. B — Personal review says Matrix",
		].join("\n");

		const preview = buildQdvlImportPreview({
			questionMarkdown,
			schoolAnswerMarkdown,
			reviewAnswerMarkdown,
		});

		const byNo = (no: string) =>
			preview.questions.filter((q) => q.originalNo === no);

		// Unparsed block captured, not dropped
		const unparsed = preview.questions.filter((q) => q.status === "unparsed");
		assert.equal(unparsed.length, 1);
		assert.ok(preview.anomalies.some((a) => a.kind === "unparsed_block"));

		// Q1 & Q2 clean gradable
		assert.equal(byNo("1")[0]?.status, "gradable");
		assert.deepEqual(byNo("1")[0]?.claims[0]?.optionIds, ["opt_B"]);
		assert.equal(byNo("2")[0]?.status, "gradable");
		assert.deepEqual(byNo("2")[0]?.claims[0]?.optionIds, ["opt_C"]);

		// Gap at Q3 detected AND Q4 receives answer #4 (D), NOT #3 (A)!
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "missing_number" && a.originalNo === "3",
			),
		);
		const q4 = byNo("4")[0]!;
		assert.equal(q4.status, "gradable");
		assert.deepEqual(q4.claims[0]?.optionIds, ["opt_D"]);

		// Duplicate #5 -> both marked needs_review
		const q5s = byNo("5");
		assert.equal(q5s.length, 2);
		assert.ok(q5s.every((q) => q.status === "needs_review"));
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "duplicate_number" && a.originalNo === "5",
			),
		);

		// Q6 few options -> needs_review
		assert.equal(byNo("6")[0]?.status, "needs_review");
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "few_options" && a.originalNo === "6",
			),
		);

		// Q7 out-of-range key -> needs_review
		assert.equal(byNo("7")[0]?.status, "needs_review");
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "out_of_range_key" && a.originalNo === "7",
			),
		);

		// Q8 multiple answers -> needs_review
		assert.equal(byNo("8")[0]?.status, "needs_review");
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "multiple_answers" && a.originalNo === "8",
			),
		);

		// Q9 school vs personal review conflict -> needs_review
		const q9 = byNo("9")[0]!;
		assert.equal(q9.status, "needs_review");
		assert.equal(q9.claims.length, 2);
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "conflict_key" && a.originalNo === "9",
			),
		);

		// Q10 missing key -> practice_only
		assert.equal(byNo("10")[0]?.status, "practice_only");
		assert.ok(
			preview.anomalies.some(
				(a) => a.kind === "missing_key" && a.originalNo === "10",
			),
		);
	});

	it("supports independent answer sheets in compact and table formats and stable fingerprints", () => {
		const compact = parseIndependentAnswerSheet(
			"1. A  2. B  3. C  4. D\n| 5 | T | True statement |",
			"school_key",
		);
		assert.equal(compact.length, 5);
		assert.equal(compact[0]?.rawKey, "A");
		assert.equal(compact[4]?.originalNo, "5");
		assert.equal(compact[4]?.rawKey, "T");
		assert.equal(compact[4]?.rationale, "True statement");

		const parsed = parseMarkdownQuestionBank("1. Inline test\nA. Yes\nB. No\nAnswer: A");
		assert.equal(parsed.length, 1);
		assert.equal(parsed[0]?.status, "gradable");
		assert.equal(
			computeStableFingerprint("hello\r\nworld"),
			computeStableFingerprint("hello\nworld"),
		);
	});
});

describe("QDVL bilingual retrieval & ranking", () => {
	it("matches English stem (cristae / ATP synthase) to Chinese textbook caption (嵴 / 线粒体内膜)", () => {
		assert.ok(BILINGUAL_TERM_ALIASES.cristae?.includes("嵴"));
		const groups = extractBilingualQueryGroups(
			"Where is ATP synthase located on the mitochondrial cristae?",
			["Inner mitochondrial membrane", "Cytosol", "Golgi apparatus"],
		);

		// Synonym groups contain both English and Chinese terms
		const flat = groups.flat();
		assert.ok(flat.includes("嵴"));
		assert.ok(flat.includes("线粒体内膜"));
		assert.ok(flat.includes("线粒体"));

		const ranked = scoreAndRankEvidenceCandidates(groups, [
			{
				id: "cand-golgi",
				docId: "doc-1",
				docTitle: "细胞生物学（第5版）",
				docSha256: "sha-doc-1",
				locatorKind: "figure",
				figureId: "fig:10",
				figureRelPath: "figures/fig-10.png",
				pageNo: 120,
				caption: "图6-2 高尔基体顺面与反面囊泡运输示意图",
				nearbyText: "高尔基体参与蛋白质分选与糖基化修饰。",
				heading: "第六章 内膜系统",
				figureKind: "schematic",
				sourceLabel: "教材原图",
				imageUrl: "/api/library/documents/doc-1/assets/figures/fig-10.png",
			},
			{
				id: "cand-cristae",
				docId: "doc-1",
				docTitle: "细胞生物学（第5版）",
				docSha256: "sha-doc-1",
				locatorKind: "figure",
				figureId: "fig:4",
				figureRelPath: "figures/fig-4.png",
				pageNo: 88,
				caption: "图4-3 线粒体内膜嵴与ATP合成酶结构示意图",
				nearbyText: "线粒体嵴显著增大线粒体内膜表面积，其上分布有氧化磷酸化复合物与ATP合成酶。",
				heading: "第四章 线粒体与叶绿体",
				figureKind: "diagram",
				sourceLabel: "教材原图",
				imageUrl: "/api/library/documents/doc-1/assets/figures/fig-4.png",
			},
			// Duplicate of cand-cristae (same docSha256 + figureRelPath)
			{
				id: "cand-cristae-dup",
				docId: "doc-1",
				docTitle: "细胞生物学（第5版）",
				docSha256: "sha-doc-1",
				locatorKind: "figure",
				figureId: "fig:4-dup",
				figureRelPath: "figures/fig-4.png",
				pageNo: 88,
				caption: "图4-3 线粒体内膜嵴",
				nearbyText: "",
				heading: "第四章",
				sourceLabel: "教材原图",
				imageUrl: "/api/library/documents/doc-1/assets/figures/fig-4.png",
			},
		]);

		// Deduplicated to 2 items; cristae Chinese figure ranks #1 with high confidence
		assert.equal(ranked.length, 2);
		assert.equal(ranked[0]?.id, "cand-cristae");
		assert.equal(ranked[0]?.confidence, "high");
		assert.ok(ranked[0]!.score > ranked[1]!.score);
		assert.ok(ranked[0]!.reasons.some((r) => r.includes("图注命中")));
	});

	it("always ranks pinned evidence first regardless of score", () => {
		const groups = extractBilingualQueryGroups("mitochondria cristae");
		const ranked = scoreAndRankEvidenceCandidates(groups, [
			{
				id: "high-score",
				docId: "doc-1",
				docTitle: "Cell Biology",
				docSha256: "sha-1",
				locatorKind: "figure",
				figureRelPath: "figures/mito.png",
				pageNo: 50,
				caption: "Mitochondria cristae diagram",
				nearbyText: "Cristae increase inner membrane area",
				heading: "Mitochondria",
				figureKind: "diagram",
				sourceLabel: "教材原图",
				imageUrl: "/img/mito.png",
			},
			{
				id: "pinned-page",
				docId: "doc-2",
				docTitle: "Lecture Slides",
				docSha256: "sha-2",
				locatorKind: "page",
				pageNo: 12,
				caption: "Slide 12 overview",
				nearbyText: "",
				heading: "Overview",
				sourceLabel: "课件",
				imageUrl: "/img/slide-12.png",
				pinned: true,
			},
		]);

		assert.equal(ranked[0]?.id, "pinned-page");
		assert.equal(ranked[0]?.pinned, true);
		assert.equal(ranked[0]?.confidence, "high");
	});
});

describe("QDVL grading, mastery projection & study queue", () => {
	const baseOptions = [
		{ id: "opt_A", label: "A", text: "Cristae", position: 0 },
		{ id: "opt_B", label: "B", text: "Matrix", position: 1 },
	];

	const validDecision: QdvlDecision = {
		id: "dec-1",
		questionId: "q-1",
		policy: "school_key",
		claimId: "claim-1",
		optionIds: ["opt_A"],
		confirmedAt: "2026-12-14T00:00:00.000Z",
	};

	it("blocks grading for unconfirmed, conflicting (needs_review), practice_only, and unparsed questions", () => {
		// Unconfirmed (no decision)
		assert.deepEqual(
			gradeQdvlAttempt({ status: "gradable", options: baseOptions }, null, ["opt_A"]),
			{ gradable: false, isCorrect: null, correctOptionIds: [] },
		);

		// Conflicting / needs_review
		assert.deepEqual(
			gradeQdvlAttempt({ status: "needs_review", options: baseOptions }, validDecision, ["opt_A"]),
			{ gradable: false, isCorrect: null, correctOptionIds: [] },
		);

		// practice_only policy
		assert.deepEqual(
			gradeQdvlAttempt(
				{ status: "gradable", options: baseOptions },
				{ ...validDecision, policy: "practice_only", optionIds: [] },
				["opt_A"],
			),
			{ gradable: false, isCorrect: null, correctOptionIds: [] },
		);

		// Confirmed gradable question grades accurately
		assert.deepEqual(
			gradeQdvlAttempt({ status: "gradable", options: baseOptions }, validDecision, ["opt_A"]),
			{ gradable: true, isCorrect: true, correctOptionIds: ["opt_A"] },
		);
		assert.deepEqual(
			gradeQdvlAttempt({ status: "gradable", options: baseOptions }, validDecision, ["opt_B"]),
			{ gradable: true, isCorrect: false, correctOptionIds: ["opt_A"] },
		);
	});

	it("projects mastery intervals (+1d / +3d / +7d, wrong -> +1d) and protects question_issue from downgrading", () => {
		const mkAttempt = (
			eventId: string,
			createdAt: string,
			isCorrect: boolean,
			errorTag?: QdvlAttempt["errorTag"],
		): QdvlAttempt => ({
			eventId,
			workspaceId: "ws-1",
			questionId: "q-1",
			choiceIds: isCorrect ? ["opt_A"] : ["opt_B"],
			isCorrect,
			gradable: true,
			hintLevel: 0,
			...(errorTag ? { errorTag } : {}),
			confidence: "sure",
			createdAt,
		});

		// 1 right -> +1d
		const m1 = projectMasteryFromAttempts("q-1", [
			mkAttempt("e1", "2026-12-01T10:00:00.000Z", true),
		]);
		assert.equal(m1.correctStreak, 1);
		assert.equal(m1.level, 1);
		assert.equal(m1.dueAt, "2026-12-02T10:00:00.000Z");

		// 2 right -> +3d
		const m2 = projectMasteryFromAttempts("q-1", [
			mkAttempt("e1", "2026-12-01T10:00:00.000Z", true),
			mkAttempt("e2", "2026-12-02T10:00:00.000Z", true),
		]);
		assert.equal(m2.correctStreak, 2);
		assert.equal(m2.level, 2);
		assert.equal(m2.dueAt, "2026-12-05T10:00:00.000Z");

		// 3 right -> +7d
		const m3 = projectMasteryFromAttempts("q-1", [
			mkAttempt("e1", "2026-12-01T10:00:00.000Z", true),
			mkAttempt("e2", "2026-12-02T10:00:00.000Z", true),
			mkAttempt("e3", "2026-12-05T10:00:00.000Z", true),
		]);
		assert.equal(m3.correctStreak, 3);
		assert.equal(m3.level, 3);
		assert.equal(m3.dueAt, "2026-12-12T10:00:00.000Z");

		// question_issue NEVER downgrades level, streak, scores, or wrongCount!
		const mProtected = projectMasteryFromAttempts("q-1", [
			mkAttempt("e1", "2026-12-01T10:00:00.000Z", true),
			mkAttempt("e2", "2026-12-02T10:00:00.000Z", true),
			mkAttempt("e3", "2026-12-05T10:00:00.000Z", true),
			mkAttempt("e4", "2026-12-06T10:00:00.000Z", false, "question_issue"),
		]);
		assert.equal(mProtected.level, m3.level);
		assert.equal(mProtected.correctStreak, m3.correctStreak);
		assert.equal(mProtected.wrongCount, 0);
		assert.equal(mProtected.recognitionScore, m3.recognitionScore);
		assert.equal(mProtected.recallScore, m3.recallScore);
		assert.equal(mProtected.dueAt, m3.dueAt);
		assert.equal(mProtected.lastErrorTag, "question_issue");

		// Real concept wrong -> downgrades and sets dueAt to next day (+1d)
		const mWrong = projectMasteryFromAttempts("q-1", [
			mkAttempt("e1", "2026-12-01T10:00:00.000Z", true),
			mkAttempt("e2", "2026-12-02T10:00:00.000Z", false, "concept"),
		]);
		assert.equal(mWrong.correctStreak, 0);
		assert.equal(mWrong.wrongCount, 1);
		assert.equal(mWrong.level, 0);
		assert.equal(mWrong.lastErrorTag, "concept");
		assert.equal(mWrong.dueAt, "2026-12-03T10:00:00.000Z");
	});

	it("ranks study queue: due -> repeatedly wrong -> unstudied -> rest", () => {
		const now = "2026-12-14T12:00:00.000Z";
		const mkQ = (
			id: string,
			mastery: QdvlQuestionRecord["mastery"],
		): QdvlQuestionRecord => ({
			id,
			workspaceId: "ws-1",
			bankRevId: "rev-1",
			section: "",
			originalNo: id,
			lineStart: 1,
			lineEnd: 5,
			raw: id,
			stem: id,
			type: "mcq",
			fingerprint: id,
			status: "gradable",
			options: baseOptions,
			claims: [],
			mastery,
		});

		const qRest = mkQ("rest", {
			questionId: "rest",
			recognitionScore: 0.9,
			recallScore: 0.9,
			explanationScore: 0.9,
			level: 4,
			correctStreak: 3,
			wrongCount: 0,
			dueAt: "2026-12-20T12:00:00.000Z",
			updatedAt: now,
		});
		const qUnstudied = mkQ("unstudied", null);
		const qRepeatWrong = mkQ("repeat-wrong", {
			questionId: "repeat-wrong",
			recognitionScore: 0.2,
			recallScore: 0.1,
			explanationScore: 0.1,
			level: 0,
			correctStreak: 0,
			wrongCount: 3,
			dueAt: "2026-12-15T12:00:00.000Z", // not due yet
			updatedAt: now,
		});
		const qDue = mkQ("due", {
			questionId: "due",
			recognitionScore: 0.5,
			recallScore: 0.5,
			explanationScore: 0.5,
			level: 2,
			correctStreak: 1,
			wrongCount: 1,
			dueAt: "2026-12-14T08:00:00.000Z", // overdue
			updatedAt: now,
		});

		const ranked = rankStudyQueue([qRest, qUnstudied, qRepeatWrong, qDue], now);
		assert.deepEqual(
			ranked.map((q) => q.id),
			["due", "repeat-wrong", "unstudied", "rest"],
		);
	});
});
