/**
 * Server-side service layer for QDVL (Question-Driven Visual Learning / 按题看图学).
 *
 * Bridges `QdvlStore` (`qdvl.sqlite`), `LibraryManager` (`library.db` + parsed figures/pages),
 * and the pure `src/core/qdvl` engine (parser, bilingual evidence retrieval, mastery/grading).
 */

import path from "node:path";
import { LIBRARY_DIR } from "../../config.ts";
import {
	buildQdvlImportPreview,
	extractBilingualQueryGroups,
	rankStudyQueue,
	scoreAndRankEvidenceCandidates,
	type QdvlCheckpoint,
	type QdvlEvidenceCandidate,
	type QdvlExportBundle,
	type QdvlImportPreview,
	type QdvlQuestionRecord,
	type QdvlSourceLabel,
} from "../core/qdvl/index.ts";
import type { LibraryChapter, LibraryDocument, LibraryFigure } from "../core/library/index.ts";
import {
	QdvlStore,
	type QdvlApplyRemoteEventResult,
	type QdvlBankRev,
	type QdvlConfirmImportResult,
	type QdvlImportBundleOptions,
	type QdvlImportBundleResult,
	type QdvlPinnedEvidenceLink,
	type QdvlSubmitAttemptInput,
	type QdvlSubmitAttemptResult,
	type QdvlSyncDeviceInfo,
	type QdvlUpsertDecisionInput,
	type QdvlUpsertDecisionResult,
	type QdvlWorkspace,
} from "../store/qdvl.ts";
import { getLibraryManager, type LibraryManager } from "./library/manager.ts";

export {
	QdvlStore,
	type QdvlApplyRemoteEventResult,
	type QdvlBankRev,
	type QdvlConfirmImportResult,
	type QdvlImportBundleOptions,
	type QdvlImportBundleResult,
	type QdvlPinnedEvidenceLink,
	type QdvlSubmitAttemptInput,
	type QdvlSubmitAttemptResult,
	type QdvlSyncDeviceInfo,
	type QdvlUpsertDecisionInput,
	type QdvlUpsertDecisionResult,
	type QdvlWorkspace,
};

// ─── Process-wide Singleton ───────────────────────────────────────────────────

const GLOBAL_QDVL_STORE_KEY = Symbol.for("learnharness.qdvl-store");

export function getQdvlStore(rootDir?: string): QdvlStore {
	const defaultRoot = path.resolve(LIBRARY_DIR);
	if (rootDir !== undefined && path.resolve(rootDir) !== defaultRoot) {
		return new QdvlStore(rootDir);
	}
	const g = globalThis as Record<symbol, QdvlStore | undefined>;
	if (!g[GLOBAL_QDVL_STORE_KEY]) {
		g[GLOBAL_QDVL_STORE_KEY] = new QdvlStore(defaultRoot);
	}
	return g[GLOBAL_QDVL_STORE_KEY]!;
}

// ─── Evidence Retrieval & Course Whitelisting ─────────────────────────────────

const QUESTION_BANK_DOC_PATTERN =
	/(?:题库|习题|真题|试卷|模拟题|参考答案|标准答案|答案解析|answer[\s_-]*key|question[\s_-]*bank|test[\s_-]*bank|exam[\s_-]*bank|quiz[\s_-]*bank)/i;

const COURSEWARE_DOC_PATTERN = /(?:课件|讲义|幻灯片|\bpptx?\b|\bslides?\b|\blecture\b)/i;

function isExcludedQuestionBankDoc(doc: LibraryDocument): boolean {
	const haystack = `${doc.title} ${doc.originalFilename} ${doc.folder}`;
	return QUESTION_BANK_DOC_PATTERN.test(haystack);
}

function isCoursewareDoc(doc: LibraryDocument): boolean {
	const haystack = `${doc.title} ${doc.originalFilename} ${doc.folder}`;
	if (COURSEWARE_DOC_PATTERN.test(haystack)) return true;
	const mime = doc.mimeType.toLowerCase();
	return mime.includes("presentation") || mime.includes("powerpoint");
}

function sourceLabelForDoc(doc: LibraryDocument, locatorKind: "figure" | "page"): QdvlSourceLabel {
	if (isCoursewareDoc(doc)) return "课件";
	return locatorKind === "figure" ? "教材原图" : "教材原页";
}

function buildFigureImageUrl(docId: string, relPath: string): string {
	const encodedPath = relPath
		.replace(/^\/+/, "")
		.split("/")
		.filter(Boolean)
		.map(encodeURIComponent)
		.join("/");
	return `/api/library/documents/${encodeURIComponent(docId)}/assets/${encodedPath}`;
}

function buildPageImageUrl(docId: string, pageNo: number): string {
	return `/api/library/documents/${encodeURIComponent(docId)}/pages/${pageNo}/image`;
}

function headingForPage(chapters: readonly LibraryChapter[], pageNo: number | null): string {
	if (pageNo === null || chapters.length === 0) return "";
	let best: LibraryChapter | null = null;
	for (const ch of chapters) {
		if (ch.pageStart !== null && ch.pageStart <= pageNo) {
			if (!best || (best.pageStart ?? -1) <= ch.pageStart) {
				best = ch;
			}
		}
	}
	return best?.title ?? "";
}

function matchFigureByStableRelPath(figures: readonly LibraryFigure[], relPath?: string): LibraryFigure | null {
	if (!relPath) return null;
	const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const exact = figures.find((f) => f.relPath.replace(/\\/g, "/").replace(/^\/+/, "") === normalized);
	if (exact) return exact;
	const base = path.posix.basename(normalized);
	if (!base) return null;
	return figures.find((f) => path.posix.basename(f.relPath.replace(/\\/g, "/")) === base) ?? null;
}

export interface QdvlCourseDocumentSummary {
	id: string;
	title: string;
	sha256: string;
	pageCount: number;
	sourceLabel: QdvlSourceLabel;
	figures: Array<{
		id: string;
		pageNo: number | null;
		relPath: string;
		caption: string;
		kind: string;
		imageUrl: string;
	}>;
}

export interface QdvlUnavailablePinnedLink {
	linkId: string;
	docSha256: string;
	docTitle: string;
	locatorKind: "figure" | "page";
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	reason: string;
}

export interface QdvlTextExcerpt {
	docId: string;
	docTitle: string;
	pageNo: number;
	chapterTitle: string | null;
	snippet: string;
	sourceLabel: QdvlSourceLabel;
}

export interface QdvlEvidenceResult {
	questionId: string;
	workspaceId: string;
	courseId: string;
	queryGroups: string[][];
	candidates: QdvlEvidenceCandidate[];
	pinnedLinks: QdvlPinnedEvidenceLink[];
	unavailablePinnedLinks: QdvlUnavailablePinnedLink[];
	textExcerpts: QdvlTextExcerpt[];
	courseDocuments: QdvlCourseDocumentSummary[];
}

export function findQdvlEvidenceForQuestion(
	courseId: string,
	questionId: string,
	opts?: { mgr?: LibraryManager; store?: QdvlStore },
): QdvlEvidenceResult {
	const store = opts?.store ?? getQdvlStore();
	const mgr = opts?.mgr ?? getLibraryManager();

	const question = store.getQuestion(questionId);
	if (!question) {
		throw new Error(`Question not found: ${questionId}`);
	}

	const allCourseDocs = mgr.store.listDocuments({ courseId });
	const whitelistedDocs = allCourseDocs.filter((doc) => !isExcludedQuestionBankDoc(doc));
	const whitelistedDocIds = new Set(whitelistedDocs.map((d) => d.id));

	const docsBySha = new Map<string, LibraryDocument>();
	for (const doc of allCourseDocs) {
		const sha = doc.sha256.toLowerCase();
		if (!docsBySha.has(sha)) {
			docsBySha.set(sha, doc);
		}
	}

	const figuresByDocId = new Map<string, LibraryFigure[]>();
	const chaptersByDocId = new Map<string, LibraryChapter[]>();
	for (const doc of allCourseDocs) {
		figuresByDocId.set(doc.id, mgr.store.listFigures(doc.id));
		chaptersByDocId.set(doc.id, mgr.store.listChapters(doc.id));
	}

	const courseDocuments: QdvlCourseDocumentSummary[] = whitelistedDocs.map((doc) => {
		const figs = figuresByDocId.get(doc.id) ?? [];
		return {
			id: doc.id,
			title: doc.title,
			sha256: doc.sha256,
			pageCount: doc.pageCount,
			sourceLabel: sourceLabelForDoc(doc, "figure"),
			figures: figs.map((f) => ({
				id: f.id,
				pageNo: f.pageNo,
				relPath: f.relPath,
				caption: f.caption,
				kind: f.kind,
				imageUrl: buildFigureImageUrl(doc.id, f.relPath),
			})),
		};
	});

	// 1. Resolve pinned evidence first via stable (docSha256 + figureRelPath / pageNo).
	const pinnedLinks = store.listPinnedEvidence(question.workspaceId, questionId);
	const unavailablePinnedLinks: QdvlUnavailablePinnedLink[] = [];

	type RawCandidate = Parameters<typeof scoreAndRankEvidenceCandidates>[1][number];
	const rawCandidates: RawCandidate[] = [];

	for (const link of pinnedLinks) {
		const matchedDoc = docsBySha.get(link.docSha256.toLowerCase());
		if (!matchedDoc) {
			unavailablePinnedLinks.push({
				linkId: link.id,
				docSha256: link.docSha256,
				docTitle: link.docTitle,
				locatorKind: link.locatorKind,
				...(link.figureRelPath ? { figureRelPath: link.figureRelPath } : {}),
				pageNo: link.pageNo,
				caption: link.caption,
				reason: "对应教材文档已从课程资料库中移除",
			});
			continue;
		}

		const chapters = chaptersByDocId.get(matchedDoc.id) ?? [];
		const figures = figuresByDocId.get(matchedDoc.id) ?? [];

		if (link.locatorKind === "figure") {
			const matchedFig = matchFigureByStableRelPath(figures, link.figureRelPath);
			if (matchedFig) {
				const pageText =
					matchedFig.pageNo !== null
						? (mgr.store.getPage(matchedDoc.id, matchedFig.pageNo)?.textContent ?? "").slice(0, 600)
						: "";
				rawCandidates.push({
					id: `pinned:${link.id}`,
					docId: matchedDoc.id,
					docTitle: matchedDoc.title,
					docSha256: matchedDoc.sha256,
					locatorKind: "figure",
					figureId: matchedFig.id,
					figureRelPath: matchedFig.relPath,
					pageNo: matchedFig.pageNo,
					caption: link.caption || matchedFig.caption,
					nearbyText: pageText,
					heading: headingForPage(chapters, matchedFig.pageNo),
					figureKind: matchedFig.kind,
					sourceLabel: link.sourceLabel || sourceLabelForDoc(matchedDoc, "figure"),
					imageUrl: buildFigureImageUrl(matchedDoc.id, matchedFig.relPath),
					pinned: true,
				});
			} else if (link.pageNo !== null) {
				// Figure asset missing after re-parse, gracefully fall back to the pinned page.
				const pageText = (mgr.store.getPage(matchedDoc.id, link.pageNo)?.textContent ?? "").slice(0, 600);
				rawCandidates.push({
					id: `pinned:${link.id}`,
					docId: matchedDoc.id,
					docTitle: matchedDoc.title,
					docSha256: matchedDoc.sha256,
					locatorKind: "page",
					pageNo: link.pageNo,
					caption: link.caption,
					nearbyText: pageText,
					heading: headingForPage(chapters, link.pageNo),
					sourceLabel: sourceLabelForDoc(matchedDoc, "page"),
					imageUrl: buildPageImageUrl(matchedDoc.id, link.pageNo),
					pinned: true,
				});
			} else {
				unavailablePinnedLinks.push({
					linkId: link.id,
					docSha256: link.docSha256,
					docTitle: link.docTitle,
					locatorKind: link.locatorKind,
					...(link.figureRelPath ? { figureRelPath: link.figureRelPath } : {}),
					pageNo: link.pageNo,
					caption: link.caption,
					reason: "重新解析后未找到该图片路径",
				});
			}
		} else {
			const pageNo = link.pageNo ?? 1;
			const pageText = (mgr.store.getPage(matchedDoc.id, pageNo)?.textContent ?? "").slice(0, 600);
			rawCandidates.push({
				id: `pinned:${link.id}`,
				docId: matchedDoc.id,
				docTitle: matchedDoc.title,
				docSha256: matchedDoc.sha256,
				locatorKind: "page",
				pageNo,
				caption: link.caption,
				nearbyText: pageText,
				heading: headingForPage(chapters, pageNo),
				sourceLabel: link.sourceLabel || sourceLabelForDoc(matchedDoc, "page"),
				imageUrl: buildPageImageUrl(matchedDoc.id, pageNo),
				pinned: true,
			});
		}
	}

	// 2. Split bilingual recall across whitelisted course documents.
	const queryGroups = extractBilingualQueryGroups(
		question.stem,
		question.options.map((o) => o.text),
	);

	const uniqueTerms: string[] = [];
	const seenTerms = new Set<string>();
	for (const group of queryGroups) {
		for (const term of group) {
			const clean = term.trim();
			if (!clean || clean.length < 2) continue;
			const lower = clean.toLowerCase();
			if (seenTerms.has(lower)) continue;
			seenTerms.add(lower);
			uniqueTerms.push(clean);
			if (uniqueTerms.length >= 24) break;
		}
		if (uniqueTerms.length >= 24) break;
	}

	const hitSnippetByDocPage = new Map<string, { snippet: string; chapterTitle: string | null; score: number }>();
	const textExcerptsMap = new Map<string, QdvlTextExcerpt>();

	for (const term of uniqueTerms) {
		const hits = mgr.store.search(term, { courseId, limit: 8 });
		for (const hit of hits) {
			if (!whitelistedDocIds.has(hit.docId)) continue;
			const key = `${hit.docId}:${hit.pageNo}`;
			const existing = hitSnippetByDocPage.get(key);
			if (!existing) {
				hitSnippetByDocPage.set(key, {
					snippet: hit.snippet,
					chapterTitle: hit.chapterTitle,
					score: hit.score,
				});
			} else if (!existing.snippet.includes(hit.snippet) && existing.snippet.length < 500) {
				existing.snippet = `${existing.snippet} … ${hit.snippet}`;
			}

			if (!textExcerptsMap.has(key)) {
				const doc = whitelistedDocs.find((d) => d.id === hit.docId);
				if (doc) {
					textExcerptsMap.set(key, {
						docId: hit.docId,
						docTitle: hit.docTitle,
						pageNo: hit.pageNo,
						chapterTitle: hit.chapterTitle,
						snippet: hit.snippet,
						sourceLabel: sourceLabelForDoc(doc, "page"),
					});
				}
			}
		}
	}

	// 3. Collect figure and page candidates from whitelisted course documents.
	const pageTextCache = new Map<string, string>();
	const getPageText = (docId: string, pageNo: number | null): string => {
		if (pageNo === null) return "";
		const key = `${docId}:${pageNo}`;
		let cached = pageTextCache.get(key);
		if (cached === undefined) {
			cached = (mgr.store.getPage(docId, pageNo)?.textContent ?? "").slice(0, 800);
			pageTextCache.set(key, cached);
		}
		return cached;
	};

	const pagesWithFigures = new Set<string>();
	for (const doc of whitelistedDocs) {
		const figures = figuresByDocId.get(doc.id) ?? [];
		const chapters = chaptersByDocId.get(doc.id) ?? [];
		const figSourceLabel = sourceLabelForDoc(doc, "figure");

		for (const fig of figures) {
			if (fig.pageNo !== null) {
				pagesWithFigures.add(`${doc.id}:${fig.pageNo}`);
			}
			const hitKey = fig.pageNo !== null ? `${doc.id}:${fig.pageNo}` : "";
			const hitInfo = hitKey ? hitSnippetByDocPage.get(hitKey) : undefined;
			const pageText = getPageText(doc.id, fig.pageNo);
			const nearbyText = hitInfo?.snippet
				? `${hitInfo.snippet}\n${pageText}`.slice(0, 900)
				: pageText;

			rawCandidates.push({
				id: `fig:${doc.id}:${fig.id}`,
				docId: doc.id,
				docTitle: doc.title,
				docSha256: doc.sha256,
				locatorKind: "figure",
				figureId: fig.id,
				figureRelPath: fig.relPath,
				pageNo: fig.pageNo,
				caption: fig.caption,
				nearbyText,
				heading: hitInfo?.chapterTitle ?? headingForPage(chapters, fig.pageNo),
				figureKind: fig.kind,
				sourceLabel: figSourceLabel,
				imageUrl: buildFigureImageUrl(doc.id, fig.relPath),
			});
		}
	}

	// Add page candidates for search hits (especially useful when a page has no extracted figure).
	for (const [key, hitInfo] of hitSnippetByDocPage.entries()) {
		const [docId, pageNoStr] = key.split(":");
		const pageNo = Number(pageNoStr);
		if (!docId || !Number.isFinite(pageNo)) continue;
		const doc = whitelistedDocs.find((d) => d.id === docId);
		if (!doc) continue;
		const chapters = chaptersByDocId.get(doc.id) ?? [];
		const pageText = getPageText(doc.id, pageNo);
		rawCandidates.push({
			id: `page:${doc.id}:${pageNo}`,
			docId: doc.id,
			docTitle: doc.title,
			docSha256: doc.sha256,
			locatorKind: "page",
			pageNo,
			caption: pagesWithFigures.has(key) ? `${doc.title} P.${pageNo}` : "",
			nearbyText: `${hitInfo.snippet}\n${pageText}`.slice(0, 900),
			heading: hitInfo.chapterTitle ?? headingForPage(chapters, pageNo),
			sourceLabel: sourceLabelForDoc(doc, "page"),
			imageUrl: buildPageImageUrl(doc.id, pageNo),
		});
	}

	const candidates = scoreAndRankEvidenceCandidates(queryGroups, rawCandidates);
	const textExcerpts = Array.from(textExcerptsMap.values()).slice(0, 6);

	return {
		questionId: question.id,
		workspaceId: question.workspaceId,
		courseId,
		queryGroups,
		candidates,
		pinnedLinks,
		unavailablePinnedLinks,
		textExcerpts,
		courseDocuments,
	};
}

// ─── High-Level Server Wrappers ───────────────────────────────────────────────

export function previewQdvlImport(input: {
	questionMarkdown: string;
	schoolAnswerMarkdown?: string;
	reviewAnswerMarkdown?: string;
	declaredCount?: number;
}): QdvlImportPreview {
	return buildQdvlImportPreview(input);
}

export function confirmQdvlImport(
	input: {
		workspaceId?: string;
		courseId?: string;
		examId?: string | null;
		title?: string;
		preview?: QdvlImportPreview;
		questionMarkdown?: string;
		schoolAnswerMarkdown?: string;
		reviewAnswerMarkdown?: string;
		declaredCount?: number;
	},
	store = getQdvlStore(),
): QdvlConfirmImportResult & { workspace: QdvlWorkspace } {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: input.courseId
			? store.getOrCreateWorkspace(input.courseId, input.examId, input.title)
			: null;
	if (!workspace) {
		throw new Error("Either workspaceId or courseId is required to confirm QDVL import");
	}

	const preview =
		input.preview
		?? (typeof input.questionMarkdown === "string"
			? buildQdvlImportPreview({
				questionMarkdown: input.questionMarkdown,
				...(input.schoolAnswerMarkdown !== undefined ? { schoolAnswerMarkdown: input.schoolAnswerMarkdown } : {}),
				...(input.reviewAnswerMarkdown !== undefined ? { reviewAnswerMarkdown: input.reviewAnswerMarkdown } : {}),
				...(input.declaredCount !== undefined ? { declaredCount: input.declaredCount } : {}),
			})
			: null);
	if (!preview) {
		throw new Error("Either preview or questionMarkdown is required");
	}

	const result = store.confirmImport(workspace.id, preview);
	return { ...result, workspace };
}

export function listQdvlQuestions(
	input: { workspaceId?: string; courseId?: string; examId?: string | null },
	store = getQdvlStore(),
): {
	workspace: QdvlWorkspace | null;
	bankRev: QdvlBankRev | null;
	questions: QdvlQuestionRecord[];
	recommendedQueueIds: string[];
} {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: input.courseId
			? store.getOrCreateWorkspace(input.courseId, input.examId)
			: null;
	if (!workspace) {
		return { workspace: null, bankRev: null, questions: [], recommendedQueueIds: [] };
	}

	const bankRev = store.getLatestBankRev(workspace.id);
	const questions = store.listQuestions(workspace.id);
	const ranked = rankStudyQueue(questions);
	return {
		workspace,
		bankRev,
		questions,
		recommendedQueueIds: ranked.map((q) => q.id),
	};
}

export function upsertQdvlDecision(
	questionId: string,
	input: QdvlUpsertDecisionInput,
	store = getQdvlStore(),
): QdvlUpsertDecisionResult {
	return store.upsertDecision(questionId, input);
}

export function submitQdvlAttempt(
	input: QdvlSubmitAttemptInput,
	store = getQdvlStore(),
): QdvlSubmitAttemptResult {
	return store.submitAttempt(input);
}

export function getQdvlCheckpoint(
	input: { workspaceId?: string; courseId?: string; examId?: string | null },
	store = getQdvlStore(),
): { workspace: QdvlWorkspace | null; checkpoint: QdvlCheckpoint | null } {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: input.courseId
			? store.getOrCreateWorkspace(input.courseId, input.examId)
			: null;
	if (!workspace) {
		return { workspace: null, checkpoint: null };
	}
	return {
		workspace,
		checkpoint: store.getCheckpoint(workspace.id),
	};
}

export function saveQdvlCheckpoint(
	input: {
		workspaceId?: string;
		courseId?: string;
		examId?: string | null;
		currentQuestionId: string | null;
		mode: QdvlCheckpoint["mode"];
		step: QdvlCheckpoint["step"];
		masked: boolean;
		hintLevel: number;
		draftChoiceIds: string[];
		draftNote: string;
		updatedAt?: string;
		revision?: number;
	},
	store = getQdvlStore(),
): { workspace: QdvlWorkspace; checkpoint: QdvlCheckpoint } {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: input.courseId
			? store.getOrCreateWorkspace(input.courseId, input.examId)
			: null;
	if (!workspace) {
		throw new Error("Either workspaceId or courseId is required to save checkpoint");
	}
	const checkpoint = store.saveCheckpoint({
		workspaceId: workspace.id,
		currentQuestionId: input.currentQuestionId,
		mode: input.mode,
		step: input.step,
		masked: input.masked,
		hintLevel: input.hintLevel,
		draftChoiceIds: input.draftChoiceIds,
		draftNote: input.draftNote,
		...(input.updatedAt !== undefined ? { updatedAt: input.updatedAt } : {}),
		...(input.revision !== undefined ? { revision: input.revision } : {}),
	});
	return { workspace, checkpoint };
}

export function pinQdvlEvidence(
	input: {
		questionId: string;
		docId?: string;
		docSha256?: string;
		docTitle?: string;
		locatorKind: "figure" | "page";
		figureRelPath?: string;
		pageNo: number | null;
		caption?: string;
		sourceLabel?: QdvlSourceLabel;
	},
	opts?: { mgr?: LibraryManager; store?: QdvlStore },
): QdvlPinnedEvidenceLink {
	const store = opts?.store ?? getQdvlStore();
	const mgr = opts?.mgr ?? getLibraryManager();

	const question = store.getQuestion(input.questionId);
	if (!question) {
		throw new Error(`Question not found: ${input.questionId}`);
	}

	let docSha256 = input.docSha256?.trim() ?? "";
	let docTitle = input.docTitle?.trim() ?? "";
	let sourceLabel: QdvlSourceLabel = input.sourceLabel ?? (input.locatorKind === "figure" ? "教材原图" : "教材原页");

	if (input.docId && (!docSha256 || !docTitle)) {
		const doc = mgr.store.getDocument(input.docId);
		if (doc) {
			docSha256 = docSha256 || doc.sha256;
			docTitle = docTitle || doc.title;
			if (!input.sourceLabel) {
				sourceLabel = sourceLabelForDoc(doc, input.locatorKind);
			}
		}
	}

	if (!docSha256) {
		throw new Error("docSha256 (or a valid docId) is required to pin evidence");
	}

	return store.pinEvidenceLink(question.workspaceId, question.id, {
		docSha256,
		docTitle: docTitle || "未命名文档",
		locatorKind: input.locatorKind,
		...(input.figureRelPath ? { figureRelPath: input.figureRelPath } : {}),
		pageNo: input.pageNo,
		caption: input.caption ?? "",
		sourceLabel,
	});
}

export function unpinQdvlEvidence(
	input: { questionId: string; linkId: string },
	store = getQdvlStore(),
): boolean {
	const question = store.getQuestion(input.questionId);
	if (!question) {
		throw new Error(`Question not found: ${input.questionId}`);
	}
	return store.unpinEvidenceLink(question.workspaceId, question.id, input.linkId);
}

export function exportQdvlBundle(
	input: { workspaceId?: string; courseId: string; examId?: string | null },
	store = getQdvlStore(),
): QdvlExportBundle {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: store.getOrCreateWorkspace(input.courseId, input.examId);
	if (!workspace) {
		throw new Error("Workspace not found");
	}
	return store.exportBundle(workspace.id, workspace.courseId);
}

export function importQdvlBundle(
	input: {
		workspaceId?: string;
		courseId: string;
		examId?: string | null;
		bundle: QdvlExportBundle;
		overwriteCheckpoint?: boolean;
	},
	store = getQdvlStore(),
): QdvlImportBundleResult & { workspace: QdvlWorkspace } {
	const workspace = input.workspaceId
		? store.getWorkspace(input.workspaceId)
		: store.getOrCreateWorkspace(input.courseId, input.examId);
	if (!workspace) {
		throw new Error("Workspace not found");
	}
	const result = store.importBundle(workspace.id, input.bundle, {
		overwriteCheckpoint: input.overwriteCheckpoint,
	});
	return { ...result, workspace };
}
