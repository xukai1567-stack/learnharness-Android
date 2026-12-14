/**
 * Pure core types for the Course Library & Document Parser subsystem.
 * Browser-safe: zero Node.js or IO imports.
 */

export const BUILTIN_PARSER_PROVIDERS = [
	"native",
	"mineru-cloud",
	"mineru-custom",
	"mineru-zip",
] as const;

export type BuiltinParserProviderId = (typeof BUILTIN_PARSER_PROVIDERS)[number];
/** Open union so future document parser providers can register without breaking types. */
export type ParserProviderId = BuiltinParserProviderId | (string & {});

export type MinerUCustomProtocol = "v4-compat" | "mineru-api";
export type MinerUModelVersion = "pipeline" | "vlm" | "MinerU-HTML";

export const MINERU_CLOUD_BASE_URL = "https://mineru.net";

export interface DocumentParseOptions {
	provider: ParserProviderId;
	modelVersion?: MinerUModelVersion;
	isOcr?: boolean;
	enableFormula?: boolean;
	enableTable?: boolean;
	language?: string;
	customBaseUrl?: string;
	customProtocol?: MinerUCustomProtocol;
	/** Max pages per uploaded piece when an oversized PDF is auto-split (≤ 200). */
	splitMaxPages?: number;
	/** Max pieces of one textbook processed concurrently (1–4). */
	splitConcurrency?: number;
}

export interface LibraryParserSettings {
	defaultProvider: BuiltinParserProviderId;
	modelVersion: MinerUModelVersion;
	isOcr: boolean;
	enableFormula: boolean;
	enableTable: boolean;
	language: string;
	customBaseUrl: string;
	customProtocol: MinerUCustomProtocol;
	splitMaxPages: number;
	splitConcurrency: number;
}

export const DEFAULT_LIBRARY_PARSER_SETTINGS: Readonly<LibraryParserSettings> = Object.freeze({
	defaultProvider: "native",
	modelVersion: "vlm",
	isOcr: false,
	enableFormula: true,
	enableTable: true,
	language: "ch",
	customBaseUrl: "",
	customProtocol: "v4-compat",
	splitMaxPages: 200,
	splitConcurrency: 2,
});

export const PARSE_JOB_STATES = [
	"queued_upload",
	"uploading",
	"queued_parse",
	"parsing",
	"downloading",
	"indexing",
	"completed",
	"failed",
	"cancelled",
] as const;

export type ParseJobState = (typeof PARSE_JOB_STATES)[number];

export type DocumentParseStatus = "unparsed" | "queued" | "parsing" | "parsed" | "failed";

export interface LibraryCourse {
	id: string;
	syncId?: string;
	name: string;
	description: string;
	folderPath: string;
	createdAt: string;
	updatedAt: string;
}

export interface LibraryDocumentSourceMeta {
	origin: "upload" | "folder" | "zip-import" | "workspace";
	relativeSourcePath?: string;
	importedFromZip?: string;
	/** Stable cross-device logical reference (never an absolute host path). */
	logicalUri?: string;
	/** Original document ID preserved across `.lhdoc.zip` imports for matching existing Learning Paths. */
	originalDocId?: string;
	/** True after the original PDF/file was safely purged post-parse while keeping parsed Markdown/index intact. */
	originalPurged?: boolean;
	/** Original file size in bytes recorded before purging the original file. */
	originalSizeBytes?: number;
}

export interface LibraryDocument {
	id: string;
	courseId: string | null;
	folder: string;
	title: string;
	originalFilename: string;
	mimeType: string;
	sizeBytes: number;
	sha256: string;
	/** Path relative to LIBRARY_DIR (never absolute). */
	originalRelPath: string;
	parsedDirRelPath: string | null;
	markdownRelPath: string | null;
	contentListRelPath: string | null;
	pageCount: number;
	parseStatus: DocumentParseStatus;
	activeProvider: ParserProviderId | null;
	cacheKey: string | null;
	sourceMeta: LibraryDocumentSourceMeta;
	createdAt: string;
	updatedAt: string;
}

export interface LibraryChapter {
	id: string;
	docId: string;
	idx: number;
	level: number;
	title: string;
	pageStart: number | null;
	pageEnd: number | null;
	charStart: number;
	charEnd: number;
}

export interface LibraryPage {
	docId: string;
	pageNo: number;
	textContent: string;
	mdStart: number;
	mdEnd: number;
	hasImages: boolean;
	hasTables: boolean;
}

export type LibraryFigureKind = "image" | "table" | "equation" | "diagram" | "other";

export interface LibraryFigure {
	id: string;
	docId: string;
	pageNo: number | null;
	kind: LibraryFigureKind;
	caption: string;
	/** Path relative to LIBRARY_DIR (never absolute). */
	relPath: string;
	mimeType: string;
	bbox: number[] | null;
}

export type MinerUTokenStatusState = "active" | "exhausted" | "invalid";

export interface MinerUTokenEntrySummary {
	id: string;
	label: string;
	mask: string;
	status: MinerUTokenStatusState;
	exhaustedDay: string | null;
	lastError: string | null;
	updatedAt: string | null;
}

export interface LibraryParseJob {
	id: string;
	docId: string;
	provider: ParserProviderId;
	state: ParseJobState;
	progress: number;
	message: string;
	options: DocumentParseOptions;
	cacheKey: string;
	remoteBatchId: string | null;
	remoteTaskId: string | null;
	remoteZipUrl: string | null;
	remoteTokenId?: string | null;
	userConsented: boolean;
	attempts: number;
	error: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface LibrarySearchHit {
	docId: string;
	docTitle: string;
	courseId: string | null;
	pageNo: number;
	chapterTitle: string | null;
	snippet: string;
	score: number;
}

export interface ParserProviderInfo {
	id: ParserProviderId;
	name: string;
	description: string;
	requiresCloudUpload: boolean;
	supportsRemoteResume: boolean;
}
