import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../../config.ts";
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

export type ExamReviewTargetSource = "last_visited" | "recommended";

export interface ClientReadingPositionEntry {
	updatedAt?: number;
	pageNo?: number;
	chapterIndex?: number;
	chapterIdx?: number;
	courseId?: string | null;
}

export interface ClientLearningPathVisit {
	pathId: string;
	nodeId?: string;
	docId?: string;
	courseId?: string | null;
	visitedAt: number;
}

export interface ExamReviewClientHistory {
	readingPositions?: Record<string, ClientReadingPositionEntry>;
	lpVisits?: ClientLearningPathVisit[];
}

export type ExamReviewTarget =
	| {
			kind: "exams_page";
			url: "/exams";
			label: string;
	  }
	| {
			kind: "learning_path_node";
			source: ExamReviewTargetSource;
			url: string;
			label: string;
			examId: string;
			examTitle: string;
			pathId: string;
			nodeId?: string;
	  }
	| {
			kind: "library_document";
			source: ExamReviewTargetSource;
			url: string;
			label: string;
			examId: string;
			examTitle: string;
			docId: string;
	  }
	| {
			kind: "home_prompt";
			source: "recommended";
			url: string;
			label: string;
			examId: string;
			examTitle: string;
	  };

export interface ExamReviewTargetDeps {
	now?: () => Date;
	listExams?: () => ExamRecord[];
	listCourseDocuments?: (courseId: string) => LibraryDocument[];
	findCourseBySyncId?: (syncId: string) => { id: string } | null;
	findLinkedLearningPathNodes?: (doc: LibraryDocument) => LearningPathLinkSummary;
	isLearningPathEnabled?: () => boolean;
	clientHistory?: ExamReviewClientHistory;
}

const MAX_CLIENT_HISTORY_ENTRIES = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function asNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function asFinitePositiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asFiniteNonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function sanitizeExamReviewClientHistory(raw: unknown): ExamReviewClientHistory | undefined {
	if (!isPlainRecord(raw)) return undefined;

	let readingPositions: Record<string, ClientReadingPositionEntry> | undefined;
	if (isPlainRecord(raw.readingPositions)) {
		const out: Record<string, ClientReadingPositionEntry> = {};
		let count = 0;
		for (const [docId, value] of Object.entries(raw.readingPositions)) {
			if (count >= MAX_CLIENT_HISTORY_ENTRIES) break;
			const cleanDocId = docId.trim();
			if (!cleanDocId || !isPlainRecord(value)) continue;
			const updatedAt = asFinitePositiveNumber(value.updatedAt);
			const pageNo = asFinitePositiveNumber(value.pageNo);
			const chapterIndex = asFiniteNonNegativeInt(value.chapterIndex ?? value.chapterIdx);
			const courseId = asNonEmptyString(value.courseId);
			if (updatedAt === undefined && pageNo === undefined && chapterIndex === undefined) continue;
			out[cleanDocId] = {
				...(updatedAt !== undefined ? { updatedAt } : {}),
				...(pageNo !== undefined ? { pageNo } : {}),
				...(chapterIndex !== undefined ? { chapterIndex } : {}),
				...(courseId !== undefined ? { courseId } : {}),
			};
			count += 1;
		}
		if (count > 0) readingPositions = out;
	}

	let lpVisits: ClientLearningPathVisit[] | undefined;
	if (Array.isArray(raw.lpVisits)) {
		const out: ClientLearningPathVisit[] = [];
		for (const item of raw.lpVisits) {
			if (out.length >= MAX_CLIENT_HISTORY_ENTRIES) break;
			if (!isPlainRecord(item)) continue;
			const pathId = asNonEmptyString(item.pathId);
			const visitedAt = asFinitePositiveNumber(item.visitedAt);
			if (!pathId || visitedAt === undefined) continue;
			const nodeId = asNonEmptyString(item.nodeId);
			const docId = asNonEmptyString(item.docId);
			const courseId = asNonEmptyString(item.courseId);
			out.push({
				pathId,
				visitedAt,
				...(nodeId !== undefined ? { nodeId } : {}),
				...(docId !== undefined ? { docId } : {}),
				...(courseId !== undefined ? { courseId } : {}),
			});
		}
		if (out.length > 0) lpVisits = out;
	}

	if (!readingPositions && !lpVisits) return undefined;
	return {
		...(readingPositions ? { readingPositions } : {}),
		...(lpVisits ? { lpVisits } : {}),
	};
}

function defaultIsLearningPathEnabled(dataDir = PATHS.data): boolean {
	try {
		const stateFile = path.join(dataDir, "plugins-state.json");
		if (!fs.existsSync(stateFile)) return false;
		const st = fs.lstatSync(stateFile);
		if (st.isSymbolicLink() || !st.isFile()) return false;
		const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as unknown;
		if (!isPlainRecord(parsed)) return false;
		if (parsed.version !== 1 || parsed.communityEnabled !== true) return false;
		if (!isPlainRecord(parsed.enabled)) return false;
		return parsed.enabled["learning-path"] === true;
	} catch {
		return false;
	}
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
		const examCourseId = exam.courseId;
		const listCourseDocuments =
			deps.listCourseDocuments ??
			((courseId: string) => getLibraryManager().store.listDocuments({ courseId }));
		const findCourseBySyncId =
			deps.findCourseBySyncId ??
			(deps.listCourseDocuments ? undefined : (syncId: string) => getLibraryManager().store.findCourseBySyncId(syncId));
		const findLinks =
			deps.findLinkedLearningPathNodes ??
			((doc: LibraryDocument) => {
				const mgr = getLibraryManager();
				return defaultFindLinkedLearningPathNodes(doc, undefined, mgr.store.listChapters(doc.id));
			});
		const lpEnabled =
			deps.isLearningPathEnabled !== undefined
				? deps.isLearningPathEnabled()
				: deps.findLinkedLearningPathNodes !== undefined
					? true
					: defaultIsLearningPathEnabled();

		let resolvedCourseId = examCourseId;
		let courseDocs: LibraryDocument[] = [];
		try {
			// Enforce strict course ownership even if a custom provider returns extra documents.
			courseDocs = sortCourseDocuments(
				listCourseDocuments(examCourseId).filter((doc) => doc.courseId === examCourseId),
			);
			if (courseDocs.length === 0 && findCourseBySyncId) {
				const matchedCourse = findCourseBySyncId(examCourseId);
				if (matchedCourse && matchedCourse.id !== examCourseId) {
					resolvedCourseId = matchedCourse.id;
					courseDocs = sortCourseDocuments(
						listCourseDocuments(matchedCourse.id).filter((doc) => doc.courseId === matchedCourse.id),
					);
				}
			}
		} catch {
			courseDocs = [];
		}

		if (courseDocs.length > 0) {
			const courseDocsById = new Map<string, LibraryDocument>(courseDocs.map((doc) => [doc.id, doc]));
			const seen = new Set<string>();
			const candidateNodes: LinkedLearningPathNode[] = [];
			const verifiedNodesByKey = new Map<string, { node: LinkedLearningPathNode; docIds: Set<string> }>();
			const verifiedNodesByPath = new Map<string, LinkedLearningPathNode[]>();

			if (lpEnabled) {
				for (const doc of courseDocs) {
					try {
						const summary = findLinks(doc);
						if (!summary.pluginInstalled) continue;
						for (const node of summary.linkedNodes) {
							if (!node.pathId) continue;
							const dedupKey = `${node.pathId}:${node.nodeId}`;
							const existing = verifiedNodesByKey.get(dedupKey);
							if (existing) {
								existing.docIds.add(doc.id);
								continue;
							}
							verifiedNodesByKey.set(dedupKey, { node, docIds: new Set([doc.id]) });
							const pathList = verifiedNodesByPath.get(node.pathId) ?? [];
							pathList.push(node);
							verifiedNodesByPath.set(node.pathId, pathList);
							if (!seen.has(dedupKey)) {
								seen.add(dedupKey);
								candidateNodes.push(node);
							}
						}
					} catch {
						// Ignore broken/unreadable Learning Paths data and continue fallback chain.
					}
				}
			}

			const clientHistory = sanitizeExamReviewClientHistory(deps.clientHistory);

			// Priority 1: Most recently visited accessible Learning Path node in this exam's course.
			if (lpEnabled && clientHistory?.lpVisits && clientHistory.lpVisits.length > 0 && candidateNodes.length > 0) {
				const sortedVisits = [...clientHistory.lpVisits].sort((a, b) => b.visitedAt - a.visitedAt);
				for (const visit of sortedVisits) {
					if (visit.courseId && visit.courseId !== examCourseId && visit.courseId !== resolvedCourseId) continue;
					if (visit.docId && !courseDocsById.has(visit.docId)) continue;

					let verifiedNode: LinkedLearningPathNode | null = null;
					if (visit.nodeId) {
						const matched = verifiedNodesByKey.get(`${visit.pathId}:${visit.nodeId}`);
						if (matched) {
							verifiedNode = matched.node;
						}
					} else {
						const pathNodes = verifiedNodesByPath.get(visit.pathId);
						if (pathNodes && pathNodes.length > 0) {
							verifiedNode = selectBestLearningPathNode(pathNodes);
						}
					}

					if (verifiedNode) {
						const displayTitle = verifiedNode.nodeTitle.trim() || verifiedNode.pathTitle.trim();
						return {
							kind: "learning_path_node",
							source: "last_visited",
							url: buildLearningPathUrl(verifiedNode),
							label: displayTitle ? `继续上次学习路径：${displayTitle}` : "继续上次学习路径",
							examId: exam.id,
							examTitle: exam.title,
							pathId: verifiedNode.pathId,
							...(verifiedNode.nodeId ? { nodeId: verifiedNode.nodeId } : {}),
						};
					}
				}
			}

			// Priority 2: Most recently read existing textbook in this exam's course (ordered by readingPositions.updatedAt desc).
			if (clientHistory?.readingPositions) {
				let bestReadDoc: LibraryDocument | null = null;
				let bestReadAt = 0;
				for (const doc of courseDocs) {
					const pos = clientHistory.readingPositions[doc.id];
					if (!pos) continue;
					if (pos.courseId && pos.courseId !== examCourseId && pos.courseId !== resolvedCourseId) continue;
					const readAt = typeof pos.updatedAt === "number" && Number.isFinite(pos.updatedAt) ? pos.updatedAt : 0;
					if (readAt <= 0) continue;
					if (readAt > bestReadAt) {
						bestReadAt = readAt;
						bestReadDoc = doc;
					}
				}
				if (bestReadDoc) {
					return {
						kind: "library_document",
						source: "last_visited",
						url: `/library?docId=${encodeURIComponent(bestReadDoc.id)}`,
						label: `继续阅读《${bestReadDoc.title}》`,
						examId: exam.id,
						examTitle: exam.title,
						docId: bestReadDoc.id,
					};
				}
			}

			// Fallback 1 (recommended): Active/next Learning Path node in this course when no study history exists.
			if (lpEnabled && candidateNodes.length > 0) {
				const chosenNode = selectBestLearningPathNode(candidateNodes);
				if (chosenNode) {
					const displayTitle = chosenNode.nodeTitle.trim() || chosenNode.pathTitle.trim();
					return {
						kind: "learning_path_node",
						source: "recommended",
						url: buildLearningPathUrl(chosenNode),
						label: displayTitle ? `推荐学习路径：${displayTitle}` : "推荐学习路径",
						examId: exam.id,
						examTitle: exam.title,
						pathId: chosenNode.pathId,
						...(chosenNode.nodeId ? { nodeId: chosenNode.nodeId } : {}),
					};
				}
			}

			// Fallback 2 (recommended): Most recently updated parsed (or available) textbook in this course.
			const bestDoc = courseDocs[0]!;
			return {
				kind: "library_document",
				source: "recommended",
				url: `/library?docId=${encodeURIComponent(bestDoc.id)}`,
				label: `推荐阅读《${bestDoc.title}》`,
				examId: exam.id,
				examTitle: exam.title,
				docId: bestDoc.id,
			};
		}
	}

	// Fallback 3 (recommended): AI tutor prefill fallback.
	return {
		kind: "home_prompt",
		source: "recommended",
		url: `/?topic=${encodeURIComponent(buildExamReviewPrompt(exam, now))}`,
		label: "AI 考前复习",
		examId: exam.id,
		examTitle: exam.title,
	};
}
