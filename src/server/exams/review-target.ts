import {
	daysUntilExam,
	findNextUpcomingExam,
	formatLocalDate,
	type ExamRecord,
	type LibraryDocument,
} from "../../core/index.ts";
import { readExams } from "../../store/exams.ts";
import {
	findLinkedLearningPathNodes as defaultFindLinkedLearningPathNodes,
	getLibraryManager,
	type LearningPathLinkSummary,
	type LinkedLearningPathNode,
} from "../library/index.ts";

export type ExamReviewTarget =
	| {
			kind: "exams_page";
			url: "/exams";
			label: string;
	  }
	| {
			kind: "learning_path_node";
			url: string;
			label: string;
			examId: string;
			examTitle: string;
			pathId: string;
			nodeId?: string;
	  }
	| {
			kind: "library_document";
			url: string;
			label: string;
			examId: string;
			examTitle: string;
			docId: string;
	  }
	| {
			kind: "home_prompt";
			url: string;
			label: string;
			examId: string;
			examTitle: string;
	  };

export interface ExamReviewTargetDeps {
	now?: () => Date;
	listExams?: () => ExamRecord[];
	listCourseDocuments?: (courseId: string) => LibraryDocument[];
	findLinkedLearningPathNodes?: (doc: LibraryDocument) => LearningPathLinkSummary;
}

export function buildExamReviewPrompt(exam: ExamRecord, now: Date | string = new Date()): string {
	const todayStr = now instanceof Date ? formatLocalDate(now) : now;
	const daysLeft = daysUntilExam(exam.date, todayStr);
	const when =
		daysLeft < 0
			? `考试日期 ${exam.date}`
			: daysLeft === 0
				? "今天开考"
				: daysLeft === 1
					? "明天开考"
					: `距离开考还有 ${daysLeft} 天`;
	const parts = [
		`请帮我制定并开始「${exam.title}」的考前复习（${exam.date}${exam.time ? ` ${exam.time}` : ""}，${when}）。`,
	];
	if (exam.courseName) {
		parts.push(`关联课程为「${exam.courseName}」，请优先结合课程资料库中该课程的教材、章节与重点笔记来带我梳理。`);
	}
	if (exam.notes) {
		parts.push(`复习范围与备注：${exam.notes}`);
	}
	return parts.join("\n");
}

function parseTimestamp(iso: string | undefined): number {
	if (!iso) return 0;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : 0;
}

function sortCourseDocuments(docs: readonly LibraryDocument[]): LibraryDocument[] {
	return [...docs].sort((a, b) => {
		const aReady = a.parseStatus === "parsed" ? 1 : 0;
		const bReady = b.parseStatus === "parsed" ? 1 : 0;
		if (aReady !== bReady) return bReady - aReady;
		const aUpdated = parseTimestamp(a.updatedAt) || parseTimestamp(a.createdAt);
		const bUpdated = parseTimestamp(b.updatedAt) || parseTimestamp(b.createdAt);
		if (aUpdated !== bUpdated) return bUpdated - aUpdated;
		return a.title.localeCompare(b.title, "zh-CN");
	});
}

function progressionPriority(state: LinkedLearningPathNode["progressionState"]): number {
	if (state === "learning") return 0;
	if (state === "unstarted") return 1;
	return 2;
}

function selectBestLearningPathNode(nodes: readonly LinkedLearningPathNode[]): LinkedLearningPathNode | null {
	let best: LinkedLearningPathNode | null = null;
	let bestRank = Number.POSITIVE_INFINITY;
	for (const node of nodes) {
		if (!node.pathId) continue;
		const rank = progressionPriority(node.progressionState);
		if (rank < bestRank) {
			best = node;
			bestRank = rank;
			if (bestRank === 0) break;
		}
	}
	return best;
}

function buildLearningPathUrl(node: LinkedLearningPathNode): string {
	const qs = new URLSearchParams({ pathId: node.pathId });
	if (node.nodeId) {
		qs.set("nodeId", node.nodeId);
	}
	return `/plugins/learning-path/paths?${qs.toString()}`;
}

export function resolveExamReviewTarget(
	examIdOrNext: string,
	deps: ExamReviewTargetDeps = {},
): ExamReviewTarget {
	const now = (deps.now ?? (() => new Date()))();
	const listExams = deps.listExams ?? (() => readExams());
	const exams = listExams();

	const key = examIdOrNext.trim();
	const exam =
		key === "next"
			? (findNextUpcomingExam(exams, now)?.exam ?? null)
			: (exams.find((item) => item.id === key) ?? null);

	if (!exam) {
		return {
			kind: "exams_page",
			url: "/exams",
			label: "查看考试日程",
		};
	}

	if (exam.courseId) {
		const listCourseDocuments =
			deps.listCourseDocuments ??
			((courseId: string) => getLibraryManager().store.listDocuments({ courseId }));
		const findLinks =
			deps.findLinkedLearningPathNodes ??
			((doc: LibraryDocument) => {
				const mgr = getLibraryManager();
				return defaultFindLinkedLearningPathNodes(doc, undefined, mgr.store.listChapters(doc.id));
			});

		let courseDocs: LibraryDocument[] = [];
		try {
			courseDocs = sortCourseDocuments(listCourseDocuments(exam.courseId));
		} catch {
			courseDocs = [];
		}

		// Priority 1: Linked Learning Paths node (prefer active/learning, then first unstarted, then mastered).
		if (courseDocs.length > 0) {
			const seen = new Set<string>();
			const candidateNodes: LinkedLearningPathNode[] = [];
			for (const doc of courseDocs) {
				try {
					const summary = findLinks(doc);
					for (const node of summary.linkedNodes) {
						const dedupKey = `${node.pathId}:${node.nodeId}`;
						if (seen.has(dedupKey)) continue;
						seen.add(dedupKey);
						candidateNodes.push(node);
					}
				} catch {
					// Ignore broken/unreadable Learning Paths data and continue fallback chain.
				}
			}

			const chosenNode = selectBestLearningPathNode(candidateNodes);
			if (chosenNode) {
				const displayTitle = chosenNode.nodeTitle.trim() || chosenNode.pathTitle.trim();
				return {
					kind: "learning_path_node",
					url: buildLearningPathUrl(chosenNode),
					label: displayTitle ? `继续学习路径：${displayTitle}` : "继续学习路径",
					examId: exam.id,
					examTitle: exam.title,
					pathId: chosenNode.pathId,
					...(chosenNode.nodeId ? { nodeId: chosenNode.nodeId } : {}),
				};
			}

			// Priority 2: Most recently updated parsed (or available) textbook in the exam's course.
			const bestDoc = courseDocs[0]!;
			return {
				kind: "library_document",
				url: `/library?docId=${encodeURIComponent(bestDoc.id)}`,
				label: `继续阅读《${bestDoc.title}》`,
				examId: exam.id,
				examTitle: exam.title,
				docId: bestDoc.id,
			};
		}
	}

	// Priority 3: AI tutor prefill fallback.
	return {
		kind: "home_prompt",
		url: `/?topic=${encodeURIComponent(buildExamReviewPrompt(exam, now))}`,
		label: "AI 考前复习",
		examId: exam.id,
		examTitle: exam.title,
	};
}
