import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExamRecord, LibraryDocument } from "../src/core/index.ts";
import type { LinkedLearningPathNode } from "../src/server/library/index.ts";
import { resolveExamReviewTarget } from "../src/server/exams/review-target.ts";

function makeExam(overrides: Partial<ExamRecord> = {}): ExamRecord {
	return {
		id: "exam_1",
		title: "高等数学期末考试",
		date: "2026-12-20",
		time: "09:00-11:00",
		courseId: "course_math",
		courseName: "高等数学",
		location: "教学楼 A302",
		notes: "第 1-6 章，重点看多重积分",
		reminderDays: 3,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		...overrides,
	};
}

function makeDoc(overrides: Partial<LibraryDocument> = {}): LibraryDocument {
	return {
		id: "doc_calc_1",
		courseId: "course_math",
		folder: "",
		title: "同济高等数学上册",
		originalFilename: "calc-1.pdf",
		mimeType: "application/pdf",
		sizeBytes: 1024,
		sha256: "abc123",
		originalRelPath: "originals/doc_calc_1.pdf",
		parsedDirRelPath: "parsed/doc_calc_1",
		markdownRelPath: "parsed/doc_calc_1/full.md",
		contentListRelPath: null,
		pageCount: 320,
		parseStatus: "parsed",
		activeProvider: "mineru-cloud",
		cacheKey: null,
		sourceMeta: { origin: "upload" },
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-10T08:00:00.000Z",
		...overrides,
	};
}

function makeLpNode(overrides: Partial<LinkedLearningPathNode> = {}): LinkedLearningPathNode {
	return {
		pathId: "path_math_1",
		pathTitle: "高等数学期末冲刺",
		nodeId: "node_1",
		nodeTitle: "二重积分的计算",
		nodeType: "concept",
		progression: "in_progress",
		progressionState: "learning",
		chapter: "第 5 章",
		pages: "120-135",
		pageNo: 120,
		chapterId: "ch_5",
		...overrides,
	};
}

describe("resolveExamReviewTarget", () => {
	const fixedNow = () => new Date(2026, 11, 14, 10, 30, 0); // 2026-12-14 10:30 local

	it("returns exams_page fallback when exam ID does not exist", () => {
		const target = resolveExamReviewTarget("exam_missing", {
			now: fixedNow,
			listExams: () => [makeExam({ id: "exam_1" })],
		});
		assert.deepEqual(target, {
			kind: "exams_page",
			url: "/exams",
			label: "查看考试日程",
		});
	});

	it("returns exams_page fallback for 'next' when no upcoming exams remain", () => {
		const target = resolveExamReviewTarget("next", {
			now: fixedNow,
			listExams: () => [
				makeExam({ id: "exam_past", date: "2026-12-10" }),
				makeExam({ id: "exam_ended_today", date: "2026-12-14", time: "08:00-10:00" }),
			],
		});
		assert.deepEqual(target, {
			kind: "exams_page",
			url: "/exams",
			label: "查看考试日程",
		});
	});

	it("resolves 'next' to the soonest upcoming exam (skipping past and ended same-day exams)", () => {
		const target = resolveExamReviewTarget("next", {
			now: fixedNow,
			listExams: () => [
				makeExam({ id: "exam_past", title: "已考完", date: "2026-12-12" }),
				makeExam({ id: "exam_ended", title: "今早结束", date: "2026-12-14", time: "08:00-10:00" }),
				makeExam({ id: "exam_later", title: "线性代数", date: "2026-12-25", courseId: null, courseName: undefined }),
				makeExam({ id: "exam_soon", title: "概率论", date: "2026-12-16", courseId: null, courseName: undefined }),
			],
		});
		assert.equal(target.kind, "home_prompt");
		assert.equal(target.examId, "exam_soon");
		assert.equal(target.examTitle, "概率论");
	});

	it("Priority 1: prefers active ('learning') Learning Paths node over unstarted and mastered", () => {
		const doc = makeDoc({ id: "doc_1" });
		const target = resolveExamReviewTarget("exam_1", {
			now: fixedNow,
			listExams: () => [makeExam()],
			listCourseDocuments: () => [doc],
			findLinkedLearningPathNodes: () => ({
				pluginInstalled: true,
				totalPaths: 1,
				linkedNodes: [
					makeLpNode({ nodeId: "node_done", nodeTitle: "极限与连续", progressionState: "mastered" }),
					makeLpNode({ nodeId: "node_todo", nodeTitle: "级数收敛", progressionState: "unstarted" }),
					makeLpNode({ nodeId: "node_active", nodeTitle: "二重积分", progressionState: "learning" }),
				],
			}),
		});

		assert.equal(target.kind, "learning_path_node");
		assert.equal(target.url, "/plugins/learning-path/paths?pathId=path_math_1&nodeId=node_active");
		assert.equal(target.examId, "exam_1");
		assert.equal(target.examTitle, "高等数学期末考试");
		assert.match(target.label, /二重积分/);
	});

	it("Priority 1: picks first unstarted Learning Paths node when none are actively learning", () => {
		const doc = makeDoc({ id: "doc_1" });
		const target = resolveExamReviewTarget("exam_1", {
			now: fixedNow,
			listExams: () => [makeExam()],
			listCourseDocuments: () => [doc],
			findLinkedLearningPathNodes: () => ({
				pluginInstalled: true,
				totalPaths: 1,
				linkedNodes: [
					makeLpNode({ nodeId: "node_done", nodeTitle: "极限", progressionState: "mastered" }),
					makeLpNode({ nodeId: "node_first_todo", nodeTitle: "导数应用", progressionState: "unstarted" }),
					makeLpNode({ nodeId: "node_second_todo", nodeTitle: "积分", progressionState: "unstarted" }),
				],
			}),
		});

		assert.equal(target.kind, "learning_path_node");
		assert.equal(target.url, "/plugins/learning-path/paths?pathId=path_math_1&nodeId=node_first_todo");
	});

	it("Priority 2: falls back to the most recently updated parsed textbook when no LP nodes are linked", () => {
		const docs = [
			makeDoc({
				id: "doc_unparsed_newest",
				title: "未解析讲义",
				parseStatus: "unparsed",
				updatedAt: "2026-12-13T12:00:00.000Z",
			}),
			makeDoc({
				id: "doc_parsed_older",
				title: "高数上册",
				parseStatus: "parsed",
				updatedAt: "2026-12-08T12:00:00.000Z",
			}),
			makeDoc({
				id: "doc_parsed_newer",
				title: "高数下册",
				parseStatus: "parsed",
				updatedAt: "2026-12-12T12:00:00.000Z",
			}),
		];

		const target = resolveExamReviewTarget("exam_1", {
			now: fixedNow,
			listExams: () => [makeExam()],
			listCourseDocuments: () => docs,
			findLinkedLearningPathNodes: () => ({
				pluginInstalled: false,
				totalPaths: 0,
				linkedNodes: [],
			}),
		});

		assert.equal(target.kind, "library_document");
		assert.equal(target.url, "/library?docId=doc_parsed_newer");
		assert.equal(target.examId, "exam_1");
		assert.equal(target.examTitle, "高等数学期末考试");
		assert.match(target.label, /高数下册/);
	});

	it("Priority 3: falls back to AI home_prompt when exam has no courseId or course has no documents", () => {
		const targetNoCourse = resolveExamReviewTarget("exam_nocourse", {
			now: fixedNow,
			listExams: () => [
				makeExam({
					id: "exam_nocourse",
					title: "大学物理",
					date: "2026-12-15",
					courseId: null,
					courseName: undefined,
					notes: "电磁学重点",
				}),
			],
		});

		assert.equal(targetNoCourse.kind, "home_prompt");
		assert.equal(targetNoCourse.label, "AI 考前复习");
		assert.equal(targetNoCourse.examId, "exam_nocourse");
		assert.ok(targetNoCourse.url.startsWith("/?topic="));
		const decoded = decodeURIComponent(targetNoCourse.url.slice("/?topic=".length));
		assert.match(decoded, /大学物理/);
		assert.match(decoded, /明天开考/);
		assert.match(decoded, /电磁学重点/);

		const targetEmptyCourse = resolveExamReviewTarget("exam_empty", {
			now: fixedNow,
			listExams: () => [makeExam({ id: "exam_empty", courseId: "course_empty", courseName: "离散数学" })],
			listCourseDocuments: () => [],
		});
		assert.equal(targetEmptyCourse.kind, "home_prompt");
		const decodedEmpty = decodeURIComponent(targetEmptyCourse.url.slice("/?topic=".length));
		assert.match(decodedEmpty, /离散数学/);
	});
});
