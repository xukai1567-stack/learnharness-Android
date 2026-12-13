/**
 * Server-side adapter implementing `LibraryToolPort` over `LibraryManager`,
 * injected into Prober / Teacher / Practice agents by `src/server/chat-handler.ts`.
 */

import fs from "node:fs";
import type { LibraryToolPort } from "../../agent/tools/library.ts";
import { resolveLibraryPath } from "./disk.ts";
import { getLibraryManager, type LibraryManager } from "./manager.ts";
import { readLibraryParserSettings } from "./settings.ts";

export function createLibraryToolPort(mgr: LibraryManager = getLibraryManager()): LibraryToolPort {
	return {
		listCourses: () => mgr.store.listCourses(),
		listDocuments: (filter) => mgr.store.listDocuments(filter),
		getDocument: (docId) => mgr.store.getDocument(docId),
		listChapters: (docId) => mgr.store.listChapters(docId),
		getPage: (docId, pageNo) => mgr.store.getPage(docId, pageNo),
		listFigures: (docId, pageNo) => mgr.store.listFigures(docId, pageNo),
		getFigure: (figureId) => mgr.store.getFigure(figureId),
		resolveFigureFilePath: (figureId) => {
			const fig = mgr.store.getFigure(figureId);
			if (!fig) return null;
			const abs = resolveLibraryPath(mgr.rootDir, fig.relPath);
			return fs.existsSync(abs) ? abs : null;
		},
		resolveOriginalFilePath: (docId) => mgr.resolveOriginalFilePath(docId),
		search: (query, opts) => mgr.store.search(query, opts),
		readSection: (docId, chapterId, opts) => mgr.readSection(docId, chapterId, opts),
		getDefaultParseOptions: () => {
			const s = readLibraryParserSettings(mgr.rootDir);
			return {
				provider: s.defaultProvider,
				modelVersion: s.modelVersion,
				isOcr: s.isOcr,
				enableFormula: s.enableFormula,
				enableTable: s.enableTable,
				language: s.language,
				customBaseUrl: s.customBaseUrl,
				customProtocol: s.customProtocol,
				splitMaxPages: s.splitMaxPages,
				splitConcurrency: s.splitConcurrency,
			};
		},
		enqueueParse: (input) => mgr.enqueueParse(input),
		getParseStatus: ({ jobId, docId }) => {
			if (jobId) return mgr.store.getJob(jobId);
			if (docId) return mgr.store.listJobs({ docId, limit: 1 })[0] ?? null;
			return null;
		},
	};
}
