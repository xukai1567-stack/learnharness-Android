/**
 * Course Library Agent Tools (Phase 3):
 * - list_documents
 * - get_document_outline
 * - search_document
 * - read_section
 * - read_page (with optional visual PDF fallback for chemical structures / spectra / scanned pages)
 * - read_figure (returns native multimodal ImageFileResult + caption + PDF page linkage)
 * - parse_document (enforces explicit user consent before any remote/cloud upload)
 * - get_parse_status
 *
 * Pure Agent-layer module: receives storage/manager capabilities via DI (`LibraryToolPort`),
 * never imports `src/server` or `src/store` (ESLint import law compliant).
 */

import * as fsp from "node:fs/promises";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	isRemoteParserProvider,
	resolveParserEndpoint,
	type DocumentParseOptions,
	type LibraryChapter,
	type LibraryCourse,
	type LibraryDocument,
	type LibraryFigure,
	type LibraryPage,
	type LibraryParseJob,
	type LibrarySearchHit,
	type ParserProviderId,
} from "../../core/library/index.ts";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { detectSupportedImageMimeTypeFromFile, processImage } from "../image-processing/index.ts";
import { openPdfBytes } from "../subagents/pdf-ops.ts";
import { renderOpenPdfPage } from "../subagents/headless.ts";
import type { ReadModel } from "./read.ts";
import { healToolRecord } from "./heal.ts";

export const LIBRARY_TOOL_NAMES = [
	"list_documents",
	"get_document_outline",
	"search_document",
	"read_section",
	"read_page",
	"read_figure",
	"parse_document",
	"get_parse_status",
] as const;

export interface LibraryToolPort {
	listCourses(): LibraryCourse[];
	listDocuments(filter?: { courseId?: string; query?: string; status?: LibraryDocument["parseStatus"] }): LibraryDocument[];
	getDocument(docId: string): LibraryDocument | null;
	listChapters(docId: string): LibraryChapter[];
	getPage(docId: string, pageNo: number): LibraryPage | null;
	listFigures(docId: string, pageNo?: number): LibraryFigure[];
	getFigure(figureId: string): LibraryFigure | null;
	resolveFigureFilePath(figureId: string): string | null;
	resolveOriginalFilePath(docId: string): string | null;
	search(query: string, opts?: { docId?: string; courseId?: string; limit?: number }): LibrarySearchHit[];
	readSection(docId: string, chapterId: string, opts?: { maxChars?: number; offset?: number }): Promise<{
		chapter: LibraryChapter;
		content: string;
		totalChars: number;
		truncated: boolean;
	} | null>;
	getDefaultParseOptions(): DocumentParseOptions;
	enqueueParse(input: {
		docId: string;
		options: DocumentParseOptions;
		userConsented: boolean;
		forceReparse?: boolean;
	}): Promise<{ job: LibraryParseJob; cacheHit: boolean }>;
	getParseStatus(query: { jobId?: string; docId?: string }): LibraryParseJob | null;
}

const listDocumentsInput = Type.Object({
	courseId: Type.Optional(Type.String({ description: "Optional course ID filter" })),
	query: Type.Optional(Type.String({ description: "Optional filename/title substring filter" })),
	status: Type.Optional(Type.Union([
		Type.Literal("unparsed"),
		Type.Literal("queued"),
		Type.Literal("parsing"),
		Type.Literal("parsed"),
		Type.Literal("failed"),
	], { description: "Optional parse status filter" })),
});

const outlineInput = Type.Object({
	docId: Type.String({ minLength: 1, description: "Stable document ID from list_documents" }),
});

const searchDocumentInput = Type.Object({
	query: Type.String({ minLength: 1, description: "Keywords, chemical formula, concept name, or Chinese phrase" }),
	docId: Type.Optional(Type.String({ description: "Optional single document ID to scope search" })),
	courseId: Type.Optional(Type.String({ description: "Optional course ID to scope search" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Max hits (default 10)" })),
});

const readSectionInput = Type.Object({
	docId: Type.String({ minLength: 1, description: "Stable document ID" }),
	chapterId: Type.String({ minLength: 1, description: "Chapter ID from get_document_outline" }),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset for pagination (default 0)" })),
	maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 24000, description: "Max characters to return (default 10000)" })),
});

const readPageInput = Type.Object({
	docId: Type.String({ minLength: 1, description: "Stable document ID" }),
	pageNo: Type.Integer({ minimum: 1, description: "1-based PDF page number" }),
	visualFallback: Type.Optional(Type.Boolean({
		description: "Set true to render and attach the original PDF page as an image (use for complex chemical structures, spectra, cell diagrams, or unclear OCR).",
	})),
});

const readFigureInput = Type.Object({
	figureId: Type.String({ minLength: 1, description: "Figure ID from read_page or get_document_outline" }),
});

const parseDocumentInput = Type.Object({
	docId: Type.String({ minLength: 1, description: "Document ID to parse" }),
	provider: Type.Optional(Type.String({ description: "Optional parser provider override (native, mineru-cloud, mineru-custom, mineru-zip)" })),
	isOcr: Type.Optional(Type.Boolean({ description: "Force OCR for scanned PDFs" })),
	enableFormula: Type.Optional(Type.Boolean({ description: "Enable formula recognition" })),
	enableTable: Type.Optional(Type.Boolean({ description: "Enable table recognition" })),
	userConsented: Type.Optional(Type.Boolean({
		description: "MUST be true ONLY if the learner has explicitly confirmed uploading this file to the remote/cloud parser in this conversation.",
	})),
	forceReparse: Type.Optional(Type.Boolean({ description: "Bypass SHA-256 parse cache" })),
});

const parseStatusInput = Type.Object({
	jobId: Type.Optional(Type.String({ description: "Parse job ID" })),
	docId: Type.Optional(Type.String({ description: "Document ID (returns latest parse job)" })),
});

async function renderPdfPageAsImage(
	pdfAbsPath: string,
	pageNo: number,
	model?: ReadModel,
	signal?: AbortSignal,
): Promise<{ data: string; mimeType: string }> {
	const bytes = await fsp.readFile(pdfAbsPath, { signal });
	const { doc, task } = await openPdfBytes(new Uint8Array(bytes), signal);
	try {
		if (pageNo < 1 || pageNo > doc.numPages) {
			throw new Error(`PDF has ${doc.numPages} pages; page ${pageNo} does not exist.`);
		}
		const page = await doc.getPage(pageNo);
		const png = await renderOpenPdfPage(page, { dpi: 220, fitLongSide: 1400 }, signal);
		const processed = await processImage(png, "image/png", {
			resizeOptions: model?.inputLimits?.images?.resize,
		});
		if (!processed.ok) {
			return {
				data: png.toString("base64"),
				mimeType: "image/png",
			};
		}
		return {
			data: processed.data,
			mimeType: processed.mimeType,
		};
	} finally {
		await task.destroy();
	}
}

export function createLibraryTools(
	port: LibraryToolPort,
	model?: ReadModel,
): Record<string, AgentTool<any>> {
	const list_documents: AgentTool<typeof listDocumentsInput> = {
		name: "list_documents",
		label: "list_documents",
		description:
			"List courses and textbooks/materials in the learner's persistent Course Library. " +
			"Always start here to discover available docIds before calling get_document_outline, search_document, read_section, read_page, or read_figure. " +
			"Never load whole textbooks at once; retrieve only the chapters, pages, or figures needed for the current question.",
		parameters: listDocumentsInput,
		execute: serverExecute("list_documents", listDocumentsInput, async (input) => {
			const courses = port.listCourses();
			const docs = port.listDocuments({
				courseId: input.courseId,
				query: input.query,
				status: input.status,
			});
			return JSON.stringify({
				courses: courses.map(c => ({ id: c.id, name: c.name, description: c.description })),
				documents: docs.map(d => ({
					docId: d.id,
					title: d.title,
					originalFilename: d.originalFilename,
					courseId: d.courseId,
					folder: d.folder,
					pageCount: d.pageCount,
					parseStatus: d.parseStatus,
					activeProvider: d.activeProvider,
				})),
			}, null, 2);
		}),
	};

	const get_document_outline: AgentTool<typeof outlineInput> = {
		name: "get_document_outline",
		label: "get_document_outline",
		description:
			"Get the chapter hierarchy (chapterId, level, title, pageStart, pageEnd) and figure inventory summary for a Course Library document. " +
			"Use this to locate relevant sections before calling read_section or read_page.",
		parameters: outlineInput,
		execute: serverExecute("get_document_outline", outlineInput, async ({ docId }) => {
			const doc = port.getDocument(docId);
			if (!doc) throw new Error(`Document not found: ${docId}`);
			const chapters = port.listChapters(docId);
			const figures = port.listFigures(docId);
			return JSON.stringify({
				docId: doc.id,
				title: doc.title,
				parseStatus: doc.parseStatus,
				pageCount: doc.pageCount,
				chapterCount: chapters.length,
				figureCount: figures.length,
				chapters: chapters.map(c => ({
					chapterId: c.id,
					level: c.level,
					title: c.title,
					pageStart: c.pageStart,
					pageEnd: c.pageEnd,
				})),
				figuresPreview: figures.slice(0, 40).map(f => ({
					figureId: f.id,
					pageNo: f.pageNo,
					kind: f.kind,
					caption: f.caption,
				})),
			}, null, 2);
		}),
	};

	const search_document: AgentTool<typeof searchDocumentInput> = {
		name: "search_document",
		label: "search_document",
		description:
			"Search indexed Course Library textbooks by keyword, concept, formula, or Chinese phrase. " +
			"Returns matching page numbers, chapter titles, and compact snippets so you can follow up with read_page or read_section.",
		parameters: searchDocumentInput,
		execute: serverExecute("search_document", searchDocumentInput, async ({ query, docId, courseId, limit }) => {
			const hits = port.search(query, { docId, courseId, limit: limit ?? 10 });
			return JSON.stringify({ query, totalHits: hits.length, hits }, null, 2);
		}),
	};

	const read_section: AgentTool<typeof readSectionInput> = {
		name: "read_section",
		label: "read_section",
		description:
			"Read a specific chapter/section of a parsed Course Library document on demand (bounded to maxChars with offset pagination).",
		parameters: readSectionInput,
		execute: serverExecute("read_section", readSectionInput, async ({ docId, chapterId, offset, maxChars }) => {
			const res = await port.readSection(docId, chapterId, { offset, maxChars: maxChars ?? 10_000 });
			if (!res) throw new Error(`Chapter ${chapterId} not found in document ${docId}`);
			const header = `[${res.chapter.title}${res.chapter.pageStart ? ` | P.${res.chapter.pageStart}${res.chapter.pageEnd && res.chapter.pageEnd !== res.chapter.pageStart ? `–${res.chapter.pageEnd}` : ""}` : ""}]`;
			const footer = res.truncated
				? `\n\n[Truncated: showing chars ${(offset ?? 0)}–${(offset ?? 0) + res.content.length} of ${res.totalChars}. Call read_section with offset=${(offset ?? 0) + res.content.length} to continue.]`
				: "";
			return `${header}\n\n${res.content}${footer}`;
		}),
	};

	const read_page: AgentTool<typeof readPageInput> = {
		name: "read_page",
		label: "read_page",
		description:
			"Read one specific PDF page from a Course Library document, including parsed text and figure IDs on that page. " +
			"Set visualFallback=true to render and inspect the original PDF page as an image whenever MinerU text/formula parsing may be imprecise (e.g. chemical structures, reaction schemes, spectra, cell diagrams, or scanned pages).",
		parameters: readPageInput,
		execute: serverExecute("read_page", readPageInput, async ({ docId, pageNo, visualFallback }, { signal }): Promise<string | ImageFileResult> => {
			const doc = port.getDocument(docId);
			if (!doc) throw new Error(`Document not found: ${docId}`);
			const page = port.getPage(docId, pageNo);
			const figs = port.listFigures(docId, pageNo);

			const lines: string[] = [
				`Document: ${doc.title} (${doc.id}) — Page ${pageNo}${doc.pageCount ? `/${doc.pageCount}` : ""}`,
			];
			if (figs.length > 0) {
				lines.push(
					"Figures on this page (use read_figure to inspect the actual image):",
					...figs.map(f => `- ${f.id} [${f.kind}]: ${f.caption || "(no caption)"}`),
				);
			}
			if (page?.textContent) {
				lines.push("", page.textContent.slice(0, 14_000));
			} else {
				lines.push("", "(No parsed text indexed for this page.)");
			}

			// Visual PDF fallback: render the original PDF page directly!
			const shouldRenderPdf = Boolean(visualFallback) || !page?.textContent;
			if (shouldRenderPdf && doc.originalFilename.toLowerCase().endsWith(".pdf")) {
				const origPdf = port.resolveOriginalFilePath(docId);
				if (origPdf) {
					const img = await renderPdfPageAsImage(origPdf, pageNo, model, signal);
					lines.push(`\n[Attached original PDF page ${pageNo} rendered as ${img.mimeType} for direct visual inspection.]`);
					if (model && !model.input.includes("image")) {
						lines.push("[Current model does not support image input; visual attachment may be omitted.]");
					}
					return {
						text: lines.join("\n"),
						images: [{ data: img.data, mimeType: img.mimeType }],
					};
				}
			}

			return lines.join("\n");
		}),
	};

	const read_figure: AgentTool<typeof readFigureInput> = {
		name: "read_figure",
		label: "read_figure",
		description:
			"Inspect an extracted figure, chemical structure, reaction diagram, cell illustration, spectrum, or table image from a Course Library document. " +
			"Returns the actual image to your vision input along with its caption and original PDF page number. " +
			"Do not assume MinerU OCR accurately transcribed complex chemical structures—always inspect the original figure image when details matter.",
		parameters: readFigureInput,
		execute: serverExecute("read_figure", readFigureInput, async ({ figureId }, { signal }): Promise<ImageFileResult> => {
			const fig = port.getFigure(figureId);
			if (!fig) throw new Error(`Figure not found: ${figureId}`);
			const fileAbs = port.resolveFigureFilePath(figureId);
			if (!fileAbs) throw new Error(`Figure image file is missing on disk: ${figureId}`);

			const detectedMime = (await detectSupportedImageMimeTypeFromFile(fileAbs)) ?? fig.mimeType;
			const buf = await fsp.readFile(fileAbs, { signal });
			const processed = await processImage(buf, detectedMime, {
				resizeOptions: model?.inputLimits?.images?.resize,
			});
			signal?.throwIfAborted();

			const meta = [
				`Figure ${fig.id} (${fig.kind}) from document ${fig.docId}${fig.pageNo !== null ? ` — Original PDF Page ${fig.pageNo}` : ""}`,
				fig.caption ? `Caption: ${fig.caption}` : "Caption: (none)",
				...(processed.ok ? processed.hints : [processed.message]),
			];
			if (model && !model.input.includes("image")) {
				meta.push("[Current model does not support images; consider switching to a vision-capable model or checking text.]");
			}
			return {
				text: meta.join("\n"),
				...(processed.ok ? { images: [{ data: processed.data, mimeType: processed.mimeType }] } : {}),
			};
		}),
	};

	const parse_document: AgentTool<typeof parseDocumentInput> = {
		name: "parse_document",
		label: "parse_document",
		description:
			"Queue parsing for a Course Library document. For local providers (native, mineru-zip), starts immediately. " +
			"For cloud/remote MinerU providers (mineru-cloud, mineru-custom), you MUST NOT set userConsented=true unless the learner explicitly confirmed uploading that file to the third-party server; otherwise ask the learner first or tell them to confirm in the Library page.",
		parameters: parseDocumentInput,
		execute: serverExecute("parse_document", parseDocumentInput, async (input) => {
			const doc = port.getDocument(input.docId);
			if (!doc) throw new Error(`Document not found: ${input.docId}`);
			const defaults = port.getDefaultParseOptions();
			const options: DocumentParseOptions = {
				...defaults,
				provider: (input.provider as ParserProviderId | undefined) ?? defaults.provider,
				...(input.isOcr !== undefined ? { isOcr: input.isOcr } : {}),
				...(input.enableFormula !== undefined ? { enableFormula: input.enableFormula } : {}),
				...(input.enableTable !== undefined ? { enableTable: input.enableTable } : {}),
			};
			if (isRemoteParserProvider(options.provider) && !input.userConsented) {
				const endpoint = resolveParserEndpoint(options) ?? "(unconfigured endpoint)";
				return JSON.stringify({
					status: "consent_required",
					message: `Cannot upload "${doc.originalFilename}" to remote parser (${endpoint}) without explicit learner consent. Ask the learner for permission or let them trigger parsing from the Library page.`,
					docId: doc.id,
					provider: options.provider,
					endpoint,
				}, null, 2);
			}
			const result = await port.enqueueParse({
				docId: doc.id,
				options,
				userConsented: Boolean(input.userConsented),
				forceReparse: Boolean(input.forceReparse),
			});
			return JSON.stringify({
				status: result.cacheHit ? "completed_from_cache" : "queued",
				cacheHit: result.cacheHit,
				job: {
					jobId: result.job.id,
					state: result.job.state,
					progress: result.job.progress,
					message: result.job.message,
				},
			}, null, 2);
		}),
	};

	const get_parse_status: AgentTool<typeof parseStatusInput> = {
		name: "get_parse_status",
		label: "get_parse_status",
		description: "Check the parse status and progress of a document or parse job in the Course Library.",
		parameters: parseStatusInput,
		execute: serverExecute("get_parse_status", parseStatusInput, async ({ jobId, docId }) => {
			if (!jobId && !docId) throw new Error("Provide either jobId or docId");
			const job = port.getParseStatus({ jobId, docId });
			const doc = docId ? port.getDocument(docId) : job ? port.getDocument(job.docId) : null;
			return JSON.stringify({
				document: doc ? { docId: doc.id, title: doc.title, parseStatus: doc.parseStatus, pageCount: doc.pageCount } : null,
				job: job ? {
					jobId: job.id,
					provider: job.provider,
					state: job.state,
					progress: job.progress,
					message: job.message,
					error: job.error,
					updatedAt: job.updatedAt,
				} : null,
			}, null, 2);
		}),
	};

	return healToolRecord({
		list_documents,
		get_document_outline,
		search_document,
		read_section,
		read_page,
		read_figure,
		parse_document,
		get_parse_status,
	});
}
