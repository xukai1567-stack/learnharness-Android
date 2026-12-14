/**
 * Persistent SQLite store for the Course Library & Document Parse Job Queue.
 * Uses Node's built-in `node:sqlite` (zero external native bindings — works
 * identically on macOS, Linux, and Android arm64 Node 26).
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { LIBRARY_DIR } from "../../config.ts";
import {
	sanitizeFolderPath,
	type DocumentParseOptions,
	type DocumentParseStatus,
	type LibraryChapter,
	type LibraryCourse,
	type LibraryDocument,
	type LibraryDocumentSourceMeta,
	type LibraryFigure,
	type LibraryFigureKind,
	type LibraryPage,
	type LibraryParseJob,
	type LibrarySearchHit,
	type ParseJobState,
	type ParserProviderId,
} from "../core/library/index.ts";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS courses (
	id TEXT PRIMARY KEY,
	sync_id TEXT,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	folder_path TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deleted_course_tombstones (
	sync_id TEXT PRIMARY KEY,
	deleted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_excluded_docs (
	sha256 TEXT PRIMARY KEY,
	excluded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deleted_doc_tombstones (
	sha256 TEXT PRIMARY KEY,
	deleted_at TEXT NOT NULL,
	doc_sync_id TEXT
);

CREATE TABLE IF NOT EXISTS documents (
	id TEXT PRIMARY KEY,
	course_id TEXT REFERENCES courses(id) ON DELETE SET NULL,
	folder TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL,
	original_filename TEXT NOT NULL,
	mime_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	original_rel_path TEXT NOT NULL,
	parsed_dir_rel_path TEXT,
	markdown_rel_path TEXT,
	content_list_rel_path TEXT,
	page_count INTEGER NOT NULL DEFAULT 0,
	parse_status TEXT NOT NULL DEFAULT 'unparsed',
	active_provider TEXT,
	cache_key TEXT,
	source_meta_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_course ON documents(course_id, folder);
CREATE INDEX IF NOT EXISTS idx_documents_sha_cache ON documents(sha256, cache_key);

CREATE TABLE IF NOT EXISTS chapters (
	id TEXT PRIMARY KEY,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	idx INTEGER NOT NULL,
	level INTEGER NOT NULL,
	title TEXT NOT NULL,
	page_start INTEGER,
	page_end INTEGER,
	char_start INTEGER NOT NULL,
	char_end INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapters_doc ON chapters(doc_id, idx);

CREATE TABLE IF NOT EXISTS pages (
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	page_no INTEGER NOT NULL,
	text_content TEXT NOT NULL,
	md_start INTEGER NOT NULL DEFAULT 0,
	md_end INTEGER NOT NULL DEFAULT 0,
	has_images INTEGER NOT NULL DEFAULT 0,
	has_tables INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (doc_id, page_no)
);

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
	doc_id UNINDEXED,
	page_no UNINDEXED,
	text_content,
	tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS figures (
	id TEXT PRIMARY KEY,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	page_no INTEGER,
	kind TEXT NOT NULL DEFAULT 'image',
	caption TEXT NOT NULL DEFAULT '',
	rel_path TEXT NOT NULL,
	mime_type TEXT NOT NULL DEFAULT 'image/png',
	bbox_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_figures_doc_page ON figures(doc_id, page_no);

CREATE TABLE IF NOT EXISTS parse_jobs (
	id TEXT PRIMARY KEY,
	doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
	provider TEXT NOT NULL,
	state TEXT NOT NULL,
	progress INTEGER NOT NULL DEFAULT 0,
	message TEXT NOT NULL DEFAULT '',
	options_json TEXT NOT NULL,
	cache_key TEXT NOT NULL,
	remote_batch_id TEXT,
	remote_task_id TEXT,
	remote_zip_url TEXT,
	remote_token_id TEXT,
	user_consented INTEGER NOT NULL DEFAULT 0,
	attempts INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parse_jobs_doc ON parse_jobs(doc_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_parse_jobs_state ON parse_jobs(state, updated_at);
`;

const ACTIVE_JOB_STATES: readonly ParseJobState[] = [
	"queued_upload",
	"uploading",
	"queued_parse",
	"parsing",
	"downloading",
	"indexing",
];

function nowIso(): string {
	return new Date().toISOString();
}

function nextMonotonicIso(prevIso?: string): string {
	const nowMs = Date.now();
	const prevMs = prevIso ? Date.parse(prevIso) : Number.NaN;
	const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
	return new Date(nextMs).toISOString();
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToCourse(row: Record<string, unknown>): LibraryCourse {
	const id = String(row.id);
	const syncId = typeof row.sync_id === "string" && row.sync_id.trim() ? row.sync_id.trim() : id;
	return {
		id,
		syncId,
		name: String(row.name),
		description: String(row.description ?? ""),
		folderPath: String(row.folder_path ?? ""),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function rowToDocument(row: Record<string, unknown>): LibraryDocument {
	return {
		id: String(row.id),
		courseId: row.course_id ? String(row.course_id) : null,
		folder: String(row.folder ?? ""),
		title: String(row.title),
		originalFilename: String(row.original_filename),
		mimeType: String(row.mime_type),
		sizeBytes: Number(row.size_bytes),
		sha256: String(row.sha256),
		originalRelPath: String(row.original_rel_path),
		parsedDirRelPath: row.parsed_dir_rel_path ? String(row.parsed_dir_rel_path) : null,
		markdownRelPath: row.markdown_rel_path ? String(row.markdown_rel_path) : null,
		contentListRelPath: row.content_list_rel_path ? String(row.content_list_rel_path) : null,
		pageCount: Number(row.page_count ?? 0),
		parseStatus: String(row.parse_status) as DocumentParseStatus,
		activeProvider: row.active_provider ? (String(row.active_provider) as ParserProviderId) : null,
		cacheKey: row.cache_key ? String(row.cache_key) : null,
		sourceMeta: parseJsonSafe<LibraryDocumentSourceMeta>(row.source_meta_json, { origin: "upload" }),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function rowToChapter(row: Record<string, unknown>): LibraryChapter {
	return {
		id: String(row.id),
		docId: String(row.doc_id),
		idx: Number(row.idx),
		level: Number(row.level),
		title: String(row.title),
		pageStart: row.page_start === null || row.page_start === undefined ? null : Number(row.page_start),
		pageEnd: row.page_end === null || row.page_end === undefined ? null : Number(row.page_end),
		charStart: Number(row.char_start),
		charEnd: Number(row.char_end),
	};
}

function rowToPage(row: Record<string, unknown>): LibraryPage {
	return {
		docId: String(row.doc_id),
		pageNo: Number(row.page_no),
		textContent: String(row.text_content),
		mdStart: Number(row.md_start ?? 0),
		mdEnd: Number(row.md_end ?? 0),
		hasImages: Boolean(row.has_images),
		hasTables: Boolean(row.has_tables),
	};
}

function rowToFigure(row: Record<string, unknown>): LibraryFigure {
	return {
		id: String(row.id),
		docId: String(row.doc_id),
		pageNo: row.page_no === null || row.page_no === undefined ? null : Number(row.page_no),
		kind: String(row.kind) as LibraryFigureKind,
		caption: String(row.caption ?? ""),
		relPath: String(row.rel_path),
		mimeType: String(row.mime_type ?? "image/png"),
		bbox: row.bbox_json ? parseJsonSafe<number[] | null>(row.bbox_json, null) : null,
	};
}

function rowToJob(row: Record<string, unknown>): LibraryParseJob {
	return {
		id: String(row.id),
		docId: String(row.doc_id),
		provider: String(row.provider) as ParserProviderId,
		state: String(row.state) as ParseJobState,
		progress: Number(row.progress ?? 0),
		message: String(row.message ?? ""),
		options: parseJsonSafe<DocumentParseOptions>(row.options_json, { provider: "native" }),
		cacheKey: String(row.cache_key),
		remoteBatchId: row.remote_batch_id ? String(row.remote_batch_id) : null,
		remoteTaskId: row.remote_task_id ? String(row.remote_task_id) : null,
		remoteZipUrl: row.remote_zip_url ? String(row.remote_zip_url) : null,
		remoteTokenId: row.remote_token_id ? String(row.remote_token_id) : null,
		userConsented: Boolean(row.user_consented),
		attempts: Number(row.attempts ?? 0),
		error: row.error ? String(row.error) : null,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function makeSnippet(text: string, query: string, maxLen = 220): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "";
	const lower = clean.toLowerCase();
	const q = query.trim().toLowerCase();
	const idx = q ? lower.indexOf(q) : -1;
	if (idx < 0) return clean.slice(0, maxLen) + (clean.length > maxLen ? "…" : "");
	const start = Math.max(0, idx - 70);
	const end = Math.min(clean.length, start + maxLen);
	return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
}

export class LibraryStore {
	readonly rootDir: string;
	readonly dbPath: string;
	private readonly db: DatabaseSync;

	constructor(rootDir = LIBRARY_DIR) {
		this.rootDir = path.resolve(rootDir);
		fs.mkdirSync(this.rootDir, { recursive: true });
		this.dbPath = path.join(this.rootDir, "library.db");
		this.db = new DatabaseSync(this.dbPath);
		// Use DELETE + FULL synchronous mode so every commit flushes directly into library.db
		// instead of lingering in an uncheckpointed -wal file when Android SIGKILLs the app on upgrade.
		this.db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
		this.db.exec(SCHEMA_SQL);
		const jobCols = this.db.prepare("PRAGMA table_info(parse_jobs)").all() as Array<{ name?: string }>;
		if (!jobCols.some(c => c.name === "remote_token_id")) {
			this.db.exec("ALTER TABLE parse_jobs ADD COLUMN remote_token_id TEXT");
		}
		const courseCols = this.db.prepare("PRAGMA table_info(courses)").all() as Array<{ name?: string }>;
		if (!courseCols.some(c => c.name === "sync_id")) {
			this.db.exec("ALTER TABLE courses ADD COLUMN sync_id TEXT");
		}
		this.db.exec("UPDATE courses SET sync_id = id WHERE sync_id IS NULL OR sync_id = ''");
		this.db.exec("CREATE INDEX IF NOT EXISTS idx_courses_sync_id ON courses(sync_id)");
	}

	close(): void {
		this.db.close();
	}

	// ─── Courses ───────────────────────────────────────────────────────────────

	listCourses(): LibraryCourse[] {
		const rows = this.db.prepare("SELECT * FROM courses ORDER BY name COLLATE NOCASE ASC").all() as Record<string, unknown>[];
		return rows.map(rowToCourse);
	}

	getCourse(id: string): LibraryCourse | null {
		const row = this.db.prepare("SELECT * FROM courses WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? rowToCourse(row) : null;
	}

	findCourseBySyncId(syncId: string): LibraryCourse | null {
		const clean = syncId.trim();
		if (!clean) return null;
		const row = this.db.prepare("SELECT * FROM courses WHERE sync_id = ? OR id = ? LIMIT 1").get(clean, clean) as Record<string, unknown> | undefined;
		return row ? rowToCourse(row) : null;
	}

	createCourse(input: {
		id?: string;
		syncId?: string;
		name: string;
		description?: string;
		folderPath?: string;
		createdAt?: string;
		updatedAt?: string;
	}): LibraryCourse {
		const id = input.id?.trim() || `crs_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const syncId = input.syncId?.trim() || id;
		const now = nowIso();
		const createdAt = input.createdAt?.trim() || now;
		const updatedAt = input.updatedAt?.trim() || createdAt;
		const name = input.name.trim();
		if (!name) throw new Error("Course name is required");
		const description = (input.description ?? "").trim();
		const folderPath = sanitizeFolderPath(input.folderPath);
		this.db.prepare(
			"INSERT INTO courses (id, sync_id, name, description, folder_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		).run(id, syncId, name, description, folderPath, createdAt, updatedAt);
		this.db.prepare("DELETE FROM deleted_course_tombstones WHERE sync_id = ?").run(syncId);
		return { id, syncId, name, description, folderPath, createdAt, updatedAt };
	}

	updateCourse(
		id: string,
		patch: { name?: string; description?: string; folderPath?: string; syncId?: string; updatedAt?: string },
	): LibraryCourse | null {
		const current = this.getCourse(id);
		if (!current) return null;
		const name = patch.name !== undefined ? patch.name.trim() : current.name;
		if (!name) throw new Error("Course name cannot be empty");
		const description = patch.description !== undefined ? patch.description.trim() : current.description;
		const folderPath = patch.folderPath !== undefined ? sanitizeFolderPath(patch.folderPath) : current.folderPath;
		const syncId = patch.syncId !== undefined ? (patch.syncId.trim() || current.syncId || current.id) : (current.syncId || current.id);
		const updatedAt = patch.updatedAt?.trim() || nextMonotonicIso(current.updatedAt);
		this.db.prepare("UPDATE courses SET sync_id = ?, name = ?, description = ?, folder_path = ?, updated_at = ? WHERE id = ?")
			.run(syncId, name, description, folderPath, updatedAt, id);
		return { ...current, syncId, name, description, folderPath, updatedAt };
	}

	deleteCourse(id: string, opts?: { recordTombstone?: boolean; deletedAt?: string }): boolean {
		const existing = this.getCourse(id);
		const res = this.db.prepare("DELETE FROM courses WHERE id = ?").run(id);
		const deleted = Number(res.changes) > 0;
		if (deleted && existing && opts?.recordTombstone !== false) {
			const syncId = existing.syncId || existing.id;
			const deletedAt = opts?.deletedAt?.trim() || nextMonotonicIso(existing.updatedAt);
			this.db.prepare(
				"INSERT INTO deleted_course_tombstones (sync_id, deleted_at) VALUES (?, ?) ON CONFLICT(sync_id) DO UPDATE SET deleted_at = excluded.deleted_at",
			).run(syncId, deletedAt);
		}
		return deleted;
	}

	listDeletedCourseTombstones(): Record<string, string> {
		const rows = this.db.prepare("SELECT sync_id, deleted_at FROM deleted_course_tombstones").all() as Array<{ sync_id?: string; deleted_at?: string }>;
		const out: Record<string, string> = {};
		for (const row of rows) {
			if (typeof row.sync_id === "string" && row.sync_id && typeof row.deleted_at === "string" && row.deleted_at) {
				out[row.sync_id] = row.deleted_at;
			}
		}
		return out;
	}

	replaceDeletedCourseTombstones(tombstones: Record<string, string>): void {
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM deleted_course_tombstones").run();
			const insert = this.db.prepare("INSERT INTO deleted_course_tombstones (sync_id, deleted_at) VALUES (?, ?)");
			for (const [syncId, deletedAt] of Object.entries(tombstones)) {
				if (syncId.trim() && deletedAt.trim()) {
					insert.run(syncId.trim(), deletedAt.trim());
				}
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	// ─── Documents ─────────────────────────────────────────────────────────────

	createDocument(input: {
		id?: string;
		courseId?: string | null;
		folder?: string;
		title: string;
		originalFilename: string;
		mimeType: string;
		sizeBytes: number;
		sha256: string;
		originalRelPath: string;
		sourceMeta?: LibraryDocumentSourceMeta;
	}): LibraryDocument {
		const id = input.id ?? `doc_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const now = nowIso();
		const folder = sanitizeFolderPath(input.folder);
		const courseId = input.courseId ?? null;
		const sourceMeta: LibraryDocumentSourceMeta = input.sourceMeta ?? { origin: "upload" };
		this.db.prepare(`
			INSERT INTO documents (
				id, course_id, folder, title, original_filename, mime_type, size_bytes,
				sha256, original_rel_path, page_count, parse_status, source_meta_json,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unparsed', ?, ?, ?)
		`).run(
			id,
			courseId,
			folder,
			input.title.trim() || input.originalFilename,
			input.originalFilename,
			input.mimeType,
			input.sizeBytes,
			input.sha256.toLowerCase(),
			input.originalRelPath,
			JSON.stringify(sourceMeta),
			now,
			now,
		);
		return this.getDocument(id)!;
	}

	getDocument(id: string): LibraryDocument | null {
		const row = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? rowToDocument(row) : null;
	}

	listDocuments(filter?: { courseId?: string | null; folder?: string; status?: DocumentParseStatus; query?: string }): LibraryDocument[] {
		const clauses: string[] = [];
		const params: (string | number | null)[] = [];
		if (filter?.courseId !== undefined) {
			if (filter.courseId === null) clauses.push("course_id IS NULL");
			else { clauses.push("course_id = ?"); params.push(filter.courseId); }
		}
		if (filter?.folder !== undefined) {
			clauses.push("folder = ?");
			params.push(sanitizeFolderPath(filter.folder));
		}
		if (filter?.status) {
			clauses.push("parse_status = ?");
			params.push(filter.status);
		}
		if (filter?.query?.trim()) {
			const like = `%${filter.query.trim()}%`;
			clauses.push("(title LIKE ? OR original_filename LIKE ? OR folder LIKE ?)");
			params.push(like, like, like);
		}
		const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db.prepare(`SELECT * FROM documents ${where} ORDER BY updated_at DESC`).all(...params) as Record<string, unknown>[];
		return rows.map(rowToDocument);
	}

	updateDocument(id: string, patch: {
		courseId?: string | null;
		folder?: string;
		title?: string;
		sizeBytes?: number;
		sourceMeta?: LibraryDocumentSourceMeta;
		parseStatus?: DocumentParseStatus;
		activeProvider?: ParserProviderId | null;
		cacheKey?: string | null;
		parsedDirRelPath?: string | null;
		markdownRelPath?: string | null;
		contentListRelPath?: string | null;
		pageCount?: number;
		updatedAt?: string;
	}): LibraryDocument | null {
		const current = this.getDocument(id);
		if (!current) return null;
		const updatedAt = patch.updatedAt?.trim() || nextMonotonicIso(current.updatedAt);
		const courseId = patch.courseId !== undefined ? patch.courseId : current.courseId;
		const folder = patch.folder !== undefined ? sanitizeFolderPath(patch.folder) : current.folder;
		const title = patch.title !== undefined ? (patch.title.trim() || current.title) : current.title;
		const sizeBytes = patch.sizeBytes !== undefined ? patch.sizeBytes : current.sizeBytes;
		const sourceMeta = patch.sourceMeta !== undefined ? patch.sourceMeta : current.sourceMeta;
		const parseStatus = patch.parseStatus ?? current.parseStatus;
		const activeProvider = patch.activeProvider !== undefined ? patch.activeProvider : current.activeProvider;
		const cacheKey = patch.cacheKey !== undefined ? patch.cacheKey : current.cacheKey;
		const parsedDirRelPath = patch.parsedDirRelPath !== undefined ? patch.parsedDirRelPath : current.parsedDirRelPath;
		const markdownRelPath = patch.markdownRelPath !== undefined ? patch.markdownRelPath : current.markdownRelPath;
		const contentListRelPath = patch.contentListRelPath !== undefined ? patch.contentListRelPath : current.contentListRelPath;
		const pageCount = patch.pageCount !== undefined ? patch.pageCount : current.pageCount;

		this.db.prepare(`
			UPDATE documents SET
				course_id = ?, folder = ?, title = ?, size_bytes = ?, source_meta_json = ?,
				parse_status = ?, active_provider = ?, cache_key = ?, parsed_dir_rel_path = ?,
				markdown_rel_path = ?, content_list_rel_path = ?, page_count = ?,
				updated_at = ?
			WHERE id = ?
		`).run(
			courseId, folder, title, sizeBytes, JSON.stringify(sourceMeta),
			parseStatus, activeProvider, cacheKey,
			parsedDirRelPath, markdownRelPath, contentListRelPath, pageCount,
			updatedAt, id,
		);
		return this.getDocument(id);
	}

	batchClassifyDocuments(
		docIds: string[],
		patch: { courseId?: string | null; folder?: string },
	): LibraryDocument[] {
		const uniqueIds = [...new Set(docIds.map(id => id.trim()).filter(Boolean))];
		if (uniqueIds.length === 0) return [];
		if (patch.courseId !== undefined && patch.courseId !== null && !this.getCourse(patch.courseId)) {
			throw new Error(`Course not found: ${patch.courseId}`);
		}
		const hasCourse = patch.courseId !== undefined;
		const hasFolder = patch.folder !== undefined;
		if (!hasCourse && !hasFolder) {
			return uniqueIds.map(id => this.getDocument(id)).filter((d): d is LibraryDocument => d !== null);
		}
		const cleanFolder = hasFolder ? sanitizeFolderPath(patch.folder) : undefined;
		const updatedAt = nowIso();
		const updated: LibraryDocument[] = [];
		this.db.exec("BEGIN");
		try {
			for (const id of uniqueIds) {
				const current = this.getDocument(id);
				if (!current) continue;
				const nextCourseId = hasCourse ? patch.courseId! : current.courseId;
				const nextFolder = cleanFolder !== undefined ? cleanFolder : current.folder;
				this.db.prepare("UPDATE documents SET course_id = ?, folder = ?, updated_at = ? WHERE id = ?")
					.run(nextCourseId, nextFolder, updatedAt, id);
				const nextDoc = this.getDocument(id);
				if (nextDoc) updated.push(nextDoc);
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return updated;
	}

	deleteDocument(id: string): boolean {
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM pages_fts WHERE doc_id = ?").run(id);
			const res = this.db.prepare("DELETE FROM documents WHERE id = ?").run(id);
			this.db.exec("COMMIT");
			return Number(res.changes) > 0;
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	/** Cache lookup by file SHA-256 + deterministic parse options cache key. */
	findCachedDocument(sha256: string, cacheKey: string, excludeDocId?: string): LibraryDocument | null {
		const row = excludeDocId
			? (this.db.prepare(
				"SELECT * FROM documents WHERE sha256 = ? AND cache_key = ? AND parse_status = 'parsed' AND id != ? ORDER BY updated_at DESC LIMIT 1",
			).get(sha256.toLowerCase(), cacheKey, excludeDocId) as Record<string, unknown> | undefined)
			: (this.db.prepare(
				"SELECT * FROM documents WHERE sha256 = ? AND cache_key = ? AND parse_status = 'parsed' ORDER BY updated_at DESC LIMIT 1",
			).get(sha256.toLowerCase(), cacheKey) as Record<string, unknown> | undefined);
		return row ? rowToDocument(row) : null;
	}

	findDocumentBySha256(sha256: string, courseId?: string | null): LibraryDocument | null {
		const row = courseId !== undefined
			? (courseId === null
				? this.db.prepare("SELECT * FROM documents WHERE sha256 = ? AND course_id IS NULL ORDER BY updated_at DESC LIMIT 1").get(sha256.toLowerCase())
				: this.db.prepare("SELECT * FROM documents WHERE sha256 = ? AND course_id = ? ORDER BY updated_at DESC LIMIT 1").get(sha256.toLowerCase(), courseId))
			: this.db.prepare("SELECT * FROM documents WHERE sha256 = ? ORDER BY updated_at DESC LIMIT 1").get(sha256.toLowerCase());
		return row ? rowToDocument(row as Record<string, unknown>) : null;
	}

	// ─── Sync Exclusion & Deletion Tombstones ──────────────────────────────────

	markDocLocallyExcluded(sha256: string, excludedAt?: string): void {
		const key = sha256.trim().toLowerCase();
		if (!key) return;
		const ts = excludedAt?.trim() || nowIso();
		this.db.prepare(
			"INSERT INTO local_excluded_docs (sha256, excluded_at) VALUES (?, ?) ON CONFLICT(sha256) DO UPDATE SET excluded_at = excluded.excluded_at",
		).run(key, ts);
	}

	clearDocLocallyExcluded(sha256: string): void {
		const key = sha256.trim().toLowerCase();
		if (!key) return;
		this.db.prepare("DELETE FROM local_excluded_docs WHERE sha256 = ?").run(key);
	}

	isDocLocallyExcluded(sha256: string): boolean {
		const key = sha256.trim().toLowerCase();
		if (!key) return false;
		const row = this.db.prepare("SELECT sha256 FROM local_excluded_docs WHERE sha256 = ?").get(key) as { sha256?: string } | undefined;
		return Boolean(row?.sha256);
	}

	listLocalExcludedDocs(): Record<string, string> {
		const rows = this.db.prepare("SELECT sha256, excluded_at FROM local_excluded_docs").all() as Array<{ sha256?: string; excluded_at?: string }>;
		const out: Record<string, string> = {};
		for (const row of rows) {
			if (typeof row.sha256 === "string" && row.sha256 && typeof row.excluded_at === "string" && row.excluded_at) {
				out[row.sha256] = row.excluded_at;
			}
		}
		return out;
	}

	markDocDeletedTombstone(sha256: string, opts?: { deletedAt?: string; docSyncId?: string }): void {
		const key = sha256.trim().toLowerCase();
		if (!key) return;
		const existing = this.getDocDeletedTombstone(key);
		const ts = opts?.deletedAt?.trim() || nextMonotonicIso(existing?.deletedAt);
		const docSyncId = opts?.docSyncId?.trim() || existing?.docSyncId || null;
		this.db.prepare(
			"INSERT INTO deleted_doc_tombstones (sha256, deleted_at, doc_sync_id) VALUES (?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET deleted_at = excluded.deleted_at, doc_sync_id = COALESCE(excluded.doc_sync_id, deleted_doc_tombstones.doc_sync_id)",
		).run(key, ts, docSyncId);
	}

	clearDocDeletedTombstone(sha256: string): void {
		const key = sha256.trim().toLowerCase();
		if (!key) return;
		this.db.prepare("DELETE FROM deleted_doc_tombstones WHERE sha256 = ?").run(key);
	}

	getDocDeletedTombstone(sha256: string): { sha256: string; deletedAt: string; docSyncId?: string } | null {
		const key = sha256.trim().toLowerCase();
		if (!key) return null;
		const row = this.db.prepare("SELECT sha256, deleted_at, doc_sync_id FROM deleted_doc_tombstones WHERE sha256 = ?").get(key) as {
			sha256?: string;
			deleted_at?: string;
			doc_sync_id?: string | null;
		} | undefined;
		if (!row?.sha256 || !row.deleted_at) return null;
		return {
			sha256: row.sha256,
			deletedAt: row.deleted_at,
			...(row.doc_sync_id ? { docSyncId: row.doc_sync_id } : {}),
		};
	}

	listDeletedDocTombstones(): Record<string, { deletedAt: string; docSyncId?: string }> {
		const rows = this.db.prepare("SELECT sha256, deleted_at, doc_sync_id FROM deleted_doc_tombstones").all() as Array<{
			sha256?: string;
			deleted_at?: string;
			doc_sync_id?: string | null;
		}>;
		const out: Record<string, { deletedAt: string; docSyncId?: string }> = {};
		for (const row of rows) {
			if (typeof row.sha256 === "string" && row.sha256 && typeof row.deleted_at === "string" && row.deleted_at) {
				out[row.sha256] = {
					deletedAt: row.deleted_at,
					...(row.doc_sync_id ? { docSyncId: row.doc_sync_id } : {}),
				};
			}
		}
		return out;
	}

	// ─── Transactional Index Replacement ───────────────────────────────────────

	replaceDocumentIndex(docId: string, data: {
		provider: ParserProviderId;
		cacheKey: string;
		parsedDirRelPath: string;
		markdownRelPath: string | null;
		contentListRelPath: string | null;
		pageCount: number;
		chapters: LibraryChapter[];
		pages: LibraryPage[];
		figures: LibraryFigure[];
	}): void {
		const updatedAt = nowIso();
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM chapters WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM pages WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM pages_fts WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM figures WHERE doc_id = ?").run(docId);

			const insertChapter = this.db.prepare(
				"INSERT INTO chapters (id, doc_id, idx, level, title, page_start, page_end, char_start, char_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			);
			for (const ch of data.chapters) {
				insertChapter.run(ch.id, docId, ch.idx, ch.level, ch.title, ch.pageStart, ch.pageEnd, ch.charStart, ch.charEnd);
			}

			const insertPage = this.db.prepare(
				"INSERT INTO pages (doc_id, page_no, text_content, md_start, md_end, has_images, has_tables) VALUES (?, ?, ?, ?, ?, ?, ?)",
			);
			const insertFts = this.db.prepare(
				"INSERT INTO pages_fts (doc_id, page_no, text_content) VALUES (?, ?, ?)",
			);
			for (const p of data.pages) {
				insertPage.run(docId, p.pageNo, p.textContent, p.mdStart, p.mdEnd, p.hasImages ? 1 : 0, p.hasTables ? 1 : 0);
				insertFts.run(docId, p.pageNo, p.textContent);
			}

			const insertFigure = this.db.prepare(
				"INSERT INTO figures (id, doc_id, page_no, kind, caption, rel_path, mime_type, bbox_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			for (const fig of data.figures) {
				insertFigure.run(
					fig.id, docId, fig.pageNo, fig.kind, fig.caption, fig.relPath, fig.mimeType,
					fig.bbox ? JSON.stringify(fig.bbox) : null,
				);
			}

			this.db.prepare(`
				UPDATE documents SET
					parse_status = 'parsed',
					active_provider = ?,
					cache_key = ?,
					parsed_dir_rel_path = ?,
					markdown_rel_path = ?,
					content_list_rel_path = ?,
					page_count = ?,
					updated_at = ?
				WHERE id = ?
			`).run(
				data.provider, data.cacheKey, data.parsedDirRelPath,
				data.markdownRelPath, data.contentListRelPath, data.pageCount,
				updatedAt, docId,
			);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	/** Clear all parsed chapters/pages/figures for a document while keeping its original record. */
	clearDocumentIndex(docId: string): void {
		const updatedAt = nowIso();
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM chapters WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM pages WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM pages_fts WHERE doc_id = ?").run(docId);
			this.db.prepare("DELETE FROM figures WHERE doc_id = ?").run(docId);
			this.db.prepare(`
				UPDATE documents SET
					parse_status = 'unparsed',
					active_provider = NULL,
					cache_key = NULL,
					parsed_dir_rel_path = NULL,
					markdown_rel_path = NULL,
					content_list_rel_path = NULL,
					page_count = 0,
					updated_at = ?
				WHERE id = ?
			`).run(updatedAt, docId);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	// ─── Chapters / Pages / Figures / Search ──────────────────────────────────

	listChapters(docId: string): LibraryChapter[] {
		const rows = this.db.prepare("SELECT * FROM chapters WHERE doc_id = ? ORDER BY idx ASC").all(docId) as Record<string, unknown>[];
		return rows.map(rowToChapter);
	}

	getChapter(chapterId: string): LibraryChapter | null {
		const row = this.db.prepare("SELECT * FROM chapters WHERE id = ?").get(chapterId) as Record<string, unknown> | undefined;
		return row ? rowToChapter(row) : null;
	}

	getPage(docId: string, pageNo: number): LibraryPage | null {
		const row = this.db.prepare("SELECT * FROM pages WHERE doc_id = ? AND page_no = ?").get(docId, pageNo) as Record<string, unknown> | undefined;
		return row ? rowToPage(row) : null;
	}

	listPages(docId: string, startPage?: number, endPage?: number): LibraryPage[] {
		if (startPage !== undefined && endPage !== undefined) {
			const rows = this.db.prepare("SELECT * FROM pages WHERE doc_id = ? AND page_no >= ? AND page_no <= ? ORDER BY page_no ASC")
				.all(docId, startPage, endPage) as Record<string, unknown>[];
			return rows.map(rowToPage);
		}
		const rows = this.db.prepare("SELECT * FROM pages WHERE doc_id = ? ORDER BY page_no ASC").all(docId) as Record<string, unknown>[];
		return rows.map(rowToPage);
	}

	listFigures(docId: string, pageNo?: number): LibraryFigure[] {
		const rows = pageNo !== undefined
			? (this.db.prepare("SELECT * FROM figures WHERE doc_id = ? AND page_no = ? ORDER BY id ASC").all(docId, pageNo) as Record<string, unknown>[])
			: (this.db.prepare("SELECT * FROM figures WHERE doc_id = ? ORDER BY COALESCE(page_no, 999999) ASC, id ASC").all(docId) as Record<string, unknown>[]);
		return rows.map(rowToFigure);
	}

	getFigure(figureId: string): LibraryFigure | null {
		const row = this.db.prepare("SELECT * FROM figures WHERE id = ?").get(figureId) as Record<string, unknown> | undefined;
		return row ? rowToFigure(row) : null;
	}

	/**
	 * Lightweight full-text search across pages (FTS5 + CJK substring fallback).
	 * Returns bounded snippets without loading full textbooks into memory.
	 */
	search(query: string, opts?: { docId?: string; courseId?: string; limit?: number }): LibrarySearchHit[] {
		const trimmed = query.trim();
		if (!trimmed) return [];
		const limit = Math.max(1, Math.min(50, opts?.limit ?? 15));
		const seen = new Set<string>();
		const hits: LibrarySearchHit[] = [];

		const chapterForPage = (docId: string, pageNo: number): string | null => {
			const row = this.db.prepare(
				"SELECT title FROM chapters WHERE doc_id = ? AND page_start IS NOT NULL AND page_start <= ? ORDER BY page_start DESC, idx DESC LIMIT 1",
			).get(docId, pageNo) as { title?: string } | undefined;
			return row?.title ?? null;
		};

		// 1. Try FTS5 for tokenized terms (fast for English / space-separated queries)
		const tokens = trimmed.split(/\s+/).filter(Boolean).map(t => `"${t.replace(/"/g, '""')}"`);
		if (tokens.length > 0 && !/[\u4e00-\u9fff]/.test(trimmed)) {
			try {
				const ftsQuery = tokens.join(" AND ");
				const params: (string | number)[] = [ftsQuery];
				let filterSql = "";
				if (opts?.docId) { filterSql += " AND d.id = ?"; params.push(opts.docId); }
				if (opts?.courseId) { filterSql += " AND d.course_id = ?"; params.push(opts.courseId); }
				params.push(limit);
				const rows = this.db.prepare(`
					SELECT f.doc_id, f.page_no, f.text_content, bm25(pages_fts) AS rank,
						d.title AS doc_title, d.course_id
					FROM pages_fts f
					JOIN documents d ON d.id = f.doc_id
					WHERE pages_fts MATCH ? ${filterSql}
					ORDER BY rank ASC
					LIMIT ?
				`).all(...params) as Record<string, unknown>[];
				for (const r of rows) {
					const key = `${r.doc_id}:${r.page_no}`;
					if (seen.has(key)) continue;
					seen.add(key);
					hits.push({
						docId: String(r.doc_id),
						docTitle: String(r.doc_title),
						courseId: r.course_id ? String(r.course_id) : null,
						pageNo: Number(r.page_no),
						chapterTitle: chapterForPage(String(r.doc_id), Number(r.page_no)),
						snippet: makeSnippet(String(r.text_content), trimmed),
						score: Math.abs(Number(r.rank ?? 0)),
					});
				}
			} catch {
				// Fall through to LIKE query if FTS syntax rejects special characters.
			}
		}

		// 2. Substring LIKE search (handles CJK, chemical formulas, symbols, and FTS misses)
		if (hits.length < limit) {
			const remaining = limit - hits.length;
			const params: (string | number)[] = [`%${trimmed}%`];
			let filterSql = "";
			if (opts?.docId) { filterSql += " AND d.id = ?"; params.push(opts.docId); }
			if (opts?.courseId) { filterSql += " AND d.course_id = ?"; params.push(opts.courseId); }
			params.push(remaining * 2);
			const rows = this.db.prepare(`
				SELECT p.doc_id, p.page_no, p.text_content, d.title AS doc_title, d.course_id
				FROM pages p
				JOIN documents d ON d.id = p.doc_id
				WHERE p.text_content LIKE ? ${filterSql}
				ORDER BY p.page_no ASC
				LIMIT ?
			`).all(...params) as Record<string, unknown>[];
			for (const r of rows) {
				if (hits.length >= limit) break;
				const key = `${r.doc_id}:${r.page_no}`;
				if (seen.has(key)) continue;
				seen.add(key);
				hits.push({
					docId: String(r.doc_id),
					docTitle: String(r.doc_title),
					courseId: r.course_id ? String(r.course_id) : null,
					pageNo: Number(r.page_no),
					chapterTitle: chapterForPage(String(r.doc_id), Number(r.page_no)),
					snippet: makeSnippet(String(r.text_content), trimmed),
					score: 1,
				});
			}
		}

		return hits;
	}

	// ─── Persistent Parse Job Queue ────────────────────────────────────────────

	createJob(input: {
		id?: string;
		docId: string;
		provider: ParserProviderId;
		options: DocumentParseOptions;
		cacheKey: string;
		userConsented: boolean;
		initialState?: ParseJobState;
		message?: string;
	}): LibraryParseJob {
		const id = input.id ?? `job_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
		const now = nowIso();
		const state = input.initialState ?? "queued_upload";
		this.db.prepare(`
			INSERT INTO parse_jobs (
				id, doc_id, provider, state, progress, message, options_json,
				cache_key, user_consented, attempts, created_at, updated_at
			) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?)
		`).run(
			id,
			input.docId,
			input.provider,
			state,
			input.message ?? "",
			JSON.stringify(input.options),
			input.cacheKey,
			input.userConsented ? 1 : 0,
			now,
			now,
		);
		return this.getJob(id)!;
	}

	getJob(id: string): LibraryParseJob | null {
		const row = this.db.prepare("SELECT * FROM parse_jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? rowToJob(row) : null;
	}

	listJobs(filter?: { docId?: string; state?: ParseJobState; limit?: number }): LibraryParseJob[] {
		const clauses: string[] = [];
		const params: (string | number)[] = [];
		if (filter?.docId) { clauses.push("doc_id = ?"); params.push(filter.docId); }
		if (filter?.state) { clauses.push("state = ?"); params.push(filter.state); }
		const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
		const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
		params.push(limit);
		const rows = this.db.prepare(`SELECT * FROM parse_jobs ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
		return rows.map(rowToJob);
	}

	listRecoverableJobs(): LibraryParseJob[] {
		const placeholders = ACTIVE_JOB_STATES.map(() => "?").join(", ");
		const rows = this.db.prepare(
			`SELECT * FROM parse_jobs WHERE state IN (${placeholders}) ORDER BY created_at ASC`,
		).all(...ACTIVE_JOB_STATES) as Record<string, unknown>[];
		return rows.map(rowToJob);
	}

	updateJob(id: string, patch: {
		state?: ParseJobState;
		progress?: number;
		message?: string;
		remoteBatchId?: string | null;
		remoteTaskId?: string | null;
		remoteZipUrl?: string | null;
		remoteTokenId?: string | null;
		attempts?: number;
		error?: string | null;
	}): LibraryParseJob | null {
		const current = this.getJob(id);
		if (!current) return null;
		const updatedAt = nowIso();
		const state = patch.state ?? current.state;
		const progress = patch.progress !== undefined ? Math.max(0, Math.min(100, Math.round(patch.progress))) : current.progress;
		const message = patch.message !== undefined ? patch.message : current.message;
		const remoteBatchId = patch.remoteBatchId !== undefined ? patch.remoteBatchId : current.remoteBatchId;
		const remoteTaskId = patch.remoteTaskId !== undefined ? patch.remoteTaskId : current.remoteTaskId;
		const remoteZipUrl = patch.remoteZipUrl !== undefined ? patch.remoteZipUrl : current.remoteZipUrl;
		const remoteTokenId = patch.remoteTokenId !== undefined ? patch.remoteTokenId : (current.remoteTokenId ?? null);
		const attempts = patch.attempts !== undefined ? patch.attempts : current.attempts;
		const error = patch.error !== undefined ? patch.error : current.error;

		this.db.prepare(`
			UPDATE parse_jobs SET
				state = ?, progress = ?, message = ?,
				remote_batch_id = ?, remote_task_id = ?, remote_zip_url = ?, remote_token_id = ?,
				attempts = ?, error = ?, updated_at = ?
			WHERE id = ?
		`).run(
			state, progress, message,
			remoteBatchId, remoteTaskId, remoteZipUrl, remoteTokenId,
			attempts, error, updatedAt, id,
		);
		return this.getJob(id);
	}
}
