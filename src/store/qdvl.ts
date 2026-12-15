/**
 * Persistent SQLite store for QDVL (Question-Driven Visual Learning / 按题看图学).
 *
 * Stored in a dedicated `qdvl.sqlite` file under `LIBRARY_DIR` (separate from
 * `library.db`) so rebuilding or re-indexing the Course Library NEVER deletes
 * learning events, decisions, mastery, checkpoints, or pinned evidence.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) — zero external native
 * bindings, identical behavior across macOS, Linux, and Android arm64.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { LIBRARY_DIR } from "../../config.ts";
import {
	gradeQdvlAttempt,
	projectMasteryFromAttempts,
	type QdvlAttempt,
	type QdvlCheckpoint,
	type QdvlCheckpointConflict,
	type QdvlClaim,
	type QdvlClaimKind,
	type QdvlDecision,
	type QdvlErrorTag,
	type QdvlExportBundle,
	type QdvlImportAnomaly,
	type QdvlImportCounts,
	type QdvlImportPreview,
	type QdvlMasteryRecord,
	type QdvlOption,
	type QdvlOutboxEvent,
	type QdvlOutboxEventKind,
	type QdvlQuestionRecord,
	type QdvlQuestionStatus,
	type QdvlQuestionType,
	type QdvlReadingPosition,
	type QdvlSourceLabel,
} from "../core/qdvl/index.ts";

export interface QdvlReadingPositionV2 extends QdvlReadingPosition {
	courseSyncId?: string;
	originKeyId?: string;
	revision?: number;
}

export interface QdvlPeerDeliveryAck {
	peerKeyId: string;
	originKeyId: string;
	courseSyncId: string;
	docSha256: string;
	ackedRevision: number;
	ackedAt: string;
}

export interface LanPeerRecord {
	peerKeyId: string;
	displayName: string;
	certSha256: string;
	paused: boolean;
	revokedAt: string | null;
	lastSeenAt: string | null;
	lastHost: string | null;
	lastPort: number | null;
	lastSyncAt: string | null;
	lastSyncSummary: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface LanCourseGrantRecord {
	peerKeyId: string;
	courseSyncId: string;
	allowed: boolean;
	updatedAt: string;
}

export interface QdvlWorkspace {
	id: string;
	courseId: string;
	examId: string | null;
	title: string;
	createdAt: string;
	updatedAt: string;
}

export interface QdvlBankRev {
	id: string;
	workspaceId: string;
	importHash: string;
	declaredCount: number | null;
	counts: QdvlImportCounts;
	anomalies: QdvlImportAnomaly[];
	createdAt: string;
}

export interface QdvlPinnedEvidenceLink {
	id: string;
	workspaceId: string;
	questionId: string;
	docSha256: string;
	docTitle: string;
	locatorKind: "figure" | "page";
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	sourceLabel: QdvlSourceLabel;
	createdAt: string;
}

export interface QdvlUpsertDecisionInput {
	policy: QdvlDecision["policy"];
	claimId?: string | null;
	optionIds?: string[];
	rationale?: string;
}

export interface QdvlUpsertDecisionResult {
	decision: QdvlDecision;
	previousDecision: QdvlDecision | null;
	affectedAttemptsCount: number;
	status: QdvlQuestionStatus;
}

export interface QdvlSubmitAttemptInput {
	eventId: string;
	workspaceId?: string;
	questionId: string;
	choiceIds: string[];
	hintLevel?: number;
	errorTag?: QdvlErrorTag;
	confidence?: "sure" | "unsure" | "guess";
	activeMs?: number;
	createdAt?: string;
}

export interface QdvlSubmitAttemptResult {
	attempt: QdvlAttempt;
	mastery: QdvlMasteryRecord;
	deduplicated: boolean;
}

export interface QdvlConfirmImportResult {
	bankRev: QdvlBankRev;
	workspaceId: string;
	importedCount: number;
	counts: QdvlImportCounts;
	anomalies: QdvlImportAnomaly[];
}

export interface QdvlSyncDeviceInfo {
	deviceId: string;
	deviceLabel: string;
}

export interface QdvlImportBundleOptions {
	overwriteCheckpoint?: boolean;
}

export interface QdvlImportBundleResult {
	restoredQuestions: number;
	restoredDecisions: number;
	restoredAttempts: number;
	restoredPinnedEvidence: number;
	restoredCheckpoint: boolean;
	checkpointKeptLocal: boolean;
	checkpointConflict?: QdvlCheckpointConflict;
}

export interface QdvlApplyRemoteEventResult {
	applied: boolean;
	conflict?: boolean;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS qdvl_workspaces (
	id TEXT PRIMARY KEY,
	course_id TEXT NOT NULL,
	exam_id TEXT,
	title TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_qdvl_workspaces_course_exam
	ON qdvl_workspaces(course_id, COALESCE(exam_id, ''));

CREATE TABLE IF NOT EXISTS qdvl_bank_revs (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES qdvl_workspaces(id) ON DELETE CASCADE,
	import_hash TEXT NOT NULL,
	declared_count INTEGER,
	counts_json TEXT NOT NULL,
	anomalies_json TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qdvl_bank_revs_ws
	ON qdvl_bank_revs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qdvl_questions (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES qdvl_workspaces(id) ON DELETE CASCADE,
	bank_rev_id TEXT NOT NULL REFERENCES qdvl_bank_revs(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL DEFAULT 0,
	section TEXT NOT NULL DEFAULT '',
	original_no TEXT NOT NULL DEFAULT '',
	line_start INTEGER NOT NULL DEFAULT 0,
	line_end INTEGER NOT NULL DEFAULT 0,
	raw TEXT NOT NULL,
	stem TEXT NOT NULL,
	type TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	status TEXT NOT NULL,
	status_reason TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qdvl_questions_ws_rev
	ON qdvl_questions(workspace_id, bank_rev_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_qdvl_questions_ws_fp
	ON qdvl_questions(workspace_id, fingerprint);

CREATE TABLE IF NOT EXISTS qdvl_options (
	question_id TEXT NOT NULL REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	label TEXT NOT NULL,
	text TEXT NOT NULL,
	position INTEGER NOT NULL,
	PRIMARY KEY (question_id, id)
);
CREATE INDEX IF NOT EXISTS idx_qdvl_options_q_pos
	ON qdvl_options(question_id, position ASC);

CREATE TABLE IF NOT EXISTS qdvl_claims (
	question_id TEXT NOT NULL REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	kind TEXT NOT NULL,
	raw_key TEXT NOT NULL,
	option_ids_json TEXT NOT NULL,
	rationale TEXT NOT NULL DEFAULT '',
	section TEXT,
	original_no TEXT,
	PRIMARY KEY (question_id, id)
);
CREATE INDEX IF NOT EXISTS idx_qdvl_claims_q
	ON qdvl_claims(question_id);

CREATE TABLE IF NOT EXISTS qdvl_decisions (
	id TEXT PRIMARY KEY,
	question_id TEXT NOT NULL REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	policy TEXT NOT NULL,
	claim_id TEXT,
	option_ids_json TEXT NOT NULL,
	rationale TEXT,
	confirmed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qdvl_decisions_q
	ON qdvl_decisions(question_id, confirmed_at DESC);

CREATE TABLE IF NOT EXISTS qdvl_evidence_links (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES qdvl_workspaces(id) ON DELETE CASCADE,
	question_id TEXT NOT NULL REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	doc_sha256 TEXT NOT NULL,
	doc_title TEXT NOT NULL,
	locator_kind TEXT NOT NULL,
	figure_rel_path TEXT,
	page_no INTEGER,
	caption TEXT NOT NULL DEFAULT '',
	source_label TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qdvl_evidence_links_ws_q
	ON qdvl_evidence_links(workspace_id, question_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qdvl_attempts (
	event_id TEXT NOT NULL,
	workspace_id TEXT NOT NULL REFERENCES qdvl_workspaces(id) ON DELETE CASCADE,
	question_id TEXT NOT NULL REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	choice_ids_json TEXT NOT NULL,
	is_correct INTEGER,
	gradable INTEGER NOT NULL,
	hint_level INTEGER NOT NULL DEFAULT 0,
	error_tag TEXT,
	confidence TEXT,
	active_ms INTEGER,
	decision_id TEXT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (workspace_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_qdvl_attempts_q
	ON qdvl_attempts(question_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_qdvl_attempts_ws
	ON qdvl_attempts(workspace_id, created_at ASC);

CREATE TABLE IF NOT EXISTS qdvl_mastery (
	question_id TEXT PRIMARY KEY REFERENCES qdvl_questions(id) ON DELETE CASCADE,
	recognition_score REAL NOT NULL DEFAULT 0,
	recall_score REAL NOT NULL DEFAULT 0,
	explanation_score REAL NOT NULL DEFAULT 0,
	level INTEGER NOT NULL DEFAULT 0,
	correct_streak INTEGER NOT NULL DEFAULT 0,
	wrong_count INTEGER NOT NULL DEFAULT 0,
	last_error_tag TEXT,
	due_at TEXT,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS qdvl_checkpoints (
	workspace_id TEXT PRIMARY KEY REFERENCES qdvl_workspaces(id) ON DELETE CASCADE,
	current_question_id TEXT,
	mode TEXT NOT NULL DEFAULT 'visual_first',
	step TEXT NOT NULL DEFAULT 'explore',
	masked INTEGER NOT NULL DEFAULT 0,
	hint_level INTEGER NOT NULL DEFAULT 0,
	draft_choice_ids_json TEXT NOT NULL DEFAULT '[]',
	draft_note TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL,
	revision INTEGER NOT NULL DEFAULT 1,
	device_id TEXT,
	base_seq INTEGER
);

CREATE TABLE IF NOT EXISTS qdvl_sync_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS qdvl_peer_cursors (
	peer_device_id TEXT PRIMARY KEY,
	last_seq INTEGER NOT NULL,
	peer_label TEXT,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS qdvl_outbox (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	acked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_qdvl_outbox_pending
	ON qdvl_outbox(acked_at, seq ASC);

CREATE TABLE IF NOT EXISTS qdvl_reading_positions (
	doc_sha256 TEXT PRIMARY KEY,
	doc_id TEXT,
	doc_title TEXT NOT NULL,
	course_id TEXT,
	course_sync_id TEXT NOT NULL DEFAULT '',
	origin_key_id TEXT NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 1,
	page_no INTEGER NOT NULL,
	chapter_index INTEGER,
	scroll_ratio REAL,
	anchor_text TEXT,
	updated_at TEXT NOT NULL,
	device_id TEXT,
	device_label TEXT
);
CREATE INDEX IF NOT EXISTS idx_qdvl_reading_positions_course
	ON qdvl_reading_positions(course_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS qdvl_peer_delivery_acks (
	peer_key_id TEXT NOT NULL,
	origin_key_id TEXT NOT NULL DEFAULT '',
	course_sync_id TEXT NOT NULL DEFAULT '',
	doc_sha256 TEXT NOT NULL,
	acked_revision INTEGER NOT NULL DEFAULT 1,
	acked_at TEXT NOT NULL,
	PRIMARY KEY (peer_key_id, origin_key_id, course_sync_id, doc_sha256)
);

CREATE TABLE IF NOT EXISTS lan_peers (
	peer_key_id TEXT PRIMARY KEY,
	display_name TEXT NOT NULL,
	cert_sha256 TEXT NOT NULL,
	paused INTEGER NOT NULL DEFAULT 0,
	revoked_at TEXT,
	last_seen_at TEXT,
	last_host TEXT,
	last_port INTEGER,
	last_sync_at TEXT,
	last_sync_summary TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lan_course_grants (
	peer_key_id TEXT NOT NULL,
	course_sync_id TEXT NOT NULL,
	allowed INTEGER NOT NULL DEFAULT 1,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (peer_key_id, course_sync_id)
);

CREATE TABLE IF NOT EXISTS qdvl_applied_events (
	event_id TEXT PRIMARY KEY,
	applied_at TEXT NOT NULL
);
`;

function nowIso(): string {
	return new Date().toISOString();
}

function makeId(prefix: string): string {
	return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToWorkspace(row: Record<string, unknown>): QdvlWorkspace {
	return {
		id: String(row.id),
		courseId: String(row.course_id),
		examId: row.exam_id ? String(row.exam_id) : null,
		title: String(row.title ?? ""),
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function rowToBankRev(row: Record<string, unknown>): QdvlBankRev {
	return {
		id: String(row.id),
		workspaceId: String(row.workspace_id),
		importHash: String(row.import_hash),
		declaredCount: row.declared_count === null || row.declared_count === undefined ? null : Number(row.declared_count),
		counts: parseJsonSafe<QdvlImportCounts>(row.counts_json, {
			total: 0,
			gradable: 0,
			practiceOnly: 0,
			needsReview: 0,
			unparsed: 0,
		}),
		anomalies: parseJsonSafe<QdvlImportAnomaly[]>(row.anomalies_json, []),
		createdAt: String(row.created_at),
	};
}

function rowToOption(row: Record<string, unknown>): QdvlOption {
	return {
		id: String(row.id),
		label: String(row.label),
		text: String(row.text),
		position: Number(row.position),
	};
}

function rowToClaim(row: Record<string, unknown>): QdvlClaim {
	return {
		id: String(row.id),
		kind: String(row.kind) as QdvlClaimKind,
		rawKey: String(row.raw_key),
		optionIds: parseJsonSafe<string[]>(row.option_ids_json, []),
		rationale: String(row.rationale ?? ""),
		...(row.section ? { section: String(row.section) } : {}),
		...(row.original_no ? { originalNo: String(row.original_no) } : {}),
	};
}

function rowToDecision(row: Record<string, unknown>): QdvlDecision {
	return {
		id: String(row.id),
		questionId: String(row.question_id),
		policy: String(row.policy) as QdvlDecision["policy"],
		claimId: row.claim_id ? String(row.claim_id) : null,
		optionIds: parseJsonSafe<string[]>(row.option_ids_json, []),
		...(row.rationale !== null && row.rationale !== undefined ? { rationale: String(row.rationale) } : {}),
		confirmedAt: String(row.confirmed_at),
	};
}

function rowToAttempt(row: Record<string, unknown>): QdvlAttempt {
	return {
		eventId: String(row.event_id),
		workspaceId: String(row.workspace_id),
		questionId: String(row.question_id),
		choiceIds: parseJsonSafe<string[]>(row.choice_ids_json, []),
		isCorrect: row.is_correct === null || row.is_correct === undefined ? null : Boolean(row.is_correct),
		gradable: Boolean(row.gradable),
		hintLevel: Number(row.hint_level ?? 0),
		...(row.error_tag ? { errorTag: String(row.error_tag) as QdvlErrorTag } : {}),
		...(row.confidence ? { confidence: String(row.confidence) as "sure" | "unsure" | "guess" } : {}),
		...(row.active_ms !== null && row.active_ms !== undefined ? { activeMs: Number(row.active_ms) } : {}),
		decisionId: row.decision_id ? String(row.decision_id) : null,
		createdAt: String(row.created_at),
	};
}

function rowToMastery(row: Record<string, unknown>): QdvlMasteryRecord {
	const rawLevel = Math.max(0, Math.min(5, Math.round(Number(row.level ?? 0))));
	return {
		questionId: String(row.question_id),
		recognitionScore: Number(row.recognition_score ?? 0),
		recallScore: Number(row.recall_score ?? 0),
		explanationScore: Number(row.explanation_score ?? 0),
		level: rawLevel as QdvlMasteryRecord["level"],
		correctStreak: Number(row.correct_streak ?? 0),
		wrongCount: Number(row.wrong_count ?? 0),
		...(row.last_error_tag ? { lastErrorTag: String(row.last_error_tag) as QdvlErrorTag } : {}),
		dueAt: row.due_at ? String(row.due_at) : null,
		updatedAt: String(row.updated_at),
	};
}

function rowToPinnedEvidence(row: Record<string, unknown>): QdvlPinnedEvidenceLink {
	return {
		id: String(row.id),
		workspaceId: String(row.workspace_id),
		questionId: String(row.question_id),
		docSha256: String(row.doc_sha256),
		docTitle: String(row.doc_title),
		locatorKind: String(row.locator_kind) === "page" ? "page" : "figure",
		...(row.figure_rel_path ? { figureRelPath: String(row.figure_rel_path) } : {}),
		pageNo: row.page_no === null || row.page_no === undefined ? null : Number(row.page_no),
		caption: String(row.caption ?? ""),
		sourceLabel: String(row.source_label) as QdvlSourceLabel,
		createdAt: String(row.created_at),
	};
}

function rowToCheckpoint(row: Record<string, unknown>): QdvlCheckpoint {
	return {
		workspaceId: String(row.workspace_id),
		currentQuestionId: row.current_question_id ? String(row.current_question_id) : null,
		mode: String(row.mode) === "question_first" ? "question_first" : "visual_first",
		step: (["explore", "recall", "answer", "feedback"].includes(String(row.step))
			? String(row.step)
			: "explore") as QdvlCheckpoint["step"],
		masked: Boolean(row.masked),
		hintLevel: Number(row.hint_level ?? 0),
		draftChoiceIds: parseJsonSafe<string[]>(row.draft_choice_ids_json, []),
		draftNote: String(row.draft_note ?? ""),
		updatedAt: String(row.updated_at),
		revision: row.revision !== null && row.revision !== undefined ? Number(row.revision) : 1,
		...(row.device_id ? { deviceId: String(row.device_id) } : {}),
		...(row.base_seq !== null && row.base_seq !== undefined ? { baseSeq: Number(row.base_seq) } : {}),
	};
}

function rowToOutboxEvent(row: Record<string, unknown>): QdvlOutboxEvent {
	return {
		seq: Number(row.seq),
		eventId: String(row.event_id),
		kind: String(row.kind) as QdvlOutboxEventKind,
		payload: parseJsonSafe<Record<string, unknown>>(row.payload_json, {}),
		createdAt: String(row.created_at),
		ackedAt: row.acked_at ? String(row.acked_at) : null,
	};
}

function rowToReadingPosition(row: Record<string, unknown>): QdvlReadingPositionV2 {
	return {
		docSha256: String(row.doc_sha256),
		...(row.doc_id ? { docId: String(row.doc_id) } : {}),
		docTitle: String(row.doc_title),
		courseId: row.course_id !== null && row.course_id !== undefined ? String(row.course_id) : null,
		...(row.course_sync_id ? { courseSyncId: String(row.course_sync_id) } : {}),
		...(row.origin_key_id ? { originKeyId: String(row.origin_key_id) } : {}),
		...(row.revision !== null && row.revision !== undefined ? { revision: Number(row.revision) } : {}),
		pageNo: Number(row.page_no),
		...(row.chapter_index !== null && row.chapter_index !== undefined ? { chapterIndex: Number(row.chapter_index) } : {}),
		...(row.scroll_ratio !== null && row.scroll_ratio !== undefined ? { scrollRatio: Number(row.scroll_ratio) } : {}),
		...(row.anchor_text !== null && row.anchor_text !== undefined ? { anchorText: String(row.anchor_text) } : {}),
		updatedAt: String(row.updated_at),
		...(row.device_id ? { deviceId: String(row.device_id) } : {}),
		...(row.device_label ? { deviceLabel: String(row.device_label) } : {}),
	};
}

function compareIsoTimestamps(a: string, b: string): number {
	const tsA = Date.parse(a);
	const tsB = Date.parse(b);
	if (Number.isFinite(tsA) && Number.isFinite(tsB)) {
		if (tsA > tsB) return 1;
		if (tsA < tsB) return -1;
		return 0;
	}
	if (a > b) return 1;
	if (a < b) return -1;
	return 0;
}

export class QdvlStore {
	readonly rootDir: string;
	readonly dbPath: string;
	private readonly db: DatabaseSync;
	private txDepth = 0;

	constructor(rootDir = LIBRARY_DIR) {
		this.rootDir = path.resolve(rootDir);
		fs.mkdirSync(this.rootDir, { recursive: true });
		this.dbPath = path.join(this.rootDir, "qdvl.sqlite");
		this.db = new DatabaseSync(this.dbPath);
		this.db.exec(
			"PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
		);
		this.db.exec(SCHEMA_SQL);
		this.ensureCheckpointColumns();
		this.ensureSyncDeviceMeta();
	}

	private ensureCheckpointColumns(): void {
		const cols = this.db.prepare("PRAGMA table_info(qdvl_checkpoints)").all() as Array<{ name: string }>;
		const names = new Set(cols.map((c) => c.name));
		if (!names.has("revision")) {
			this.db.exec("ALTER TABLE qdvl_checkpoints ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
		}
		if (!names.has("device_id")) {
			this.db.exec("ALTER TABLE qdvl_checkpoints ADD COLUMN device_id TEXT");
		}
		if (!names.has("base_seq")) {
			this.db.exec("ALTER TABLE qdvl_checkpoints ADD COLUMN base_seq INTEGER");
		}
		const rposCols = this.db.prepare("PRAGMA table_info(qdvl_reading_positions)").all() as Array<{ name: string }>;
		const rposNames = new Set(rposCols.map((c) => c.name));
		if (!rposNames.has("course_sync_id")) {
			this.db.exec("ALTER TABLE qdvl_reading_positions ADD COLUMN course_sync_id TEXT NOT NULL DEFAULT ''");
		}
		if (!rposNames.has("origin_key_id")) {
			this.db.exec("ALTER TABLE qdvl_reading_positions ADD COLUMN origin_key_id TEXT NOT NULL DEFAULT ''");
		}
		if (!rposNames.has("revision")) {
			this.db.exec("ALTER TABLE qdvl_reading_positions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
		}
		const lanPeerCols = this.db.prepare("PRAGMA table_info(lan_peers)").all() as Array<{ name: string }>;
		const lanPeerNames = new Set(lanPeerCols.map((c) => c.name));
		if (!lanPeerNames.has("last_host")) {
			this.db.exec("ALTER TABLE lan_peers ADD COLUMN last_host TEXT");
		}
		if (!lanPeerNames.has("last_port")) {
			this.db.exec("ALTER TABLE lan_peers ADD COLUMN last_port INTEGER");
		}
		if (!lanPeerNames.has("last_sync_at")) {
			this.db.exec("ALTER TABLE lan_peers ADD COLUMN last_sync_at TEXT");
		}
		if (!lanPeerNames.has("last_sync_summary")) {
			this.db.exec("ALTER TABLE lan_peers ADD COLUMN last_sync_summary TEXT");
		}
	}

	private ensureSyncDeviceMeta(): void {
		const defaultDeviceId = makeId("dev");
		const envLabel = process.env.LH_DEVICE_LABEL?.trim();
		const defaultDeviceLabel =
			envLabel || (process.platform === "android" ? "Android 设备" : os.hostname() || "LearnHarness 设备");
		const stmt = this.db.prepare("INSERT OR IGNORE INTO qdvl_sync_meta (key, value) VALUES (?, ?)");
		stmt.run("device_id", defaultDeviceId);
		stmt.run("device_label", defaultDeviceLabel);
	}

	close(): void {
		this.db.close();
	}

	private inTransaction<T>(fn: () => T): T {
		if (this.txDepth > 0) {
			const sp = `sp_qdvl_${this.txDepth}`;
			this.db.exec(`SAVEPOINT ${sp}`);
			this.txDepth++;
			try {
				const res = fn();
				this.db.exec(`RELEASE SAVEPOINT ${sp}`);
				return res;
			} catch (err) {
				try {
					this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
					this.db.exec(`RELEASE SAVEPOINT ${sp}`);
				} catch {
					// Ignore rollback errors if savepoint already cleared.
				}
				throw err;
			} finally {
				this.txDepth--;
			}
		}

		this.db.exec("BEGIN IMMEDIATE");
		this.txDepth = 1;
		try {
			const res = fn();
			this.db.exec("COMMIT");
			return res;
		} catch (err) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback errors if transaction already aborted.
			}
			throw err;
		} finally {
			this.txDepth = 0;
		}
	}

	// ─── Sync Meta, Outbox & Peer Cursors ──────────────────────────────────────

	getSyncDeviceInfo(): QdvlSyncDeviceInfo {
		const rows = this.db
			.prepare("SELECT key, value FROM qdvl_sync_meta WHERE key IN ('device_id', 'device_label')")
			.all() as Array<{ key: string; value: string }>;
		const map = new Map(rows.map((r) => [r.key, r.value]));
		let deviceId = map.get("device_id") ?? "";
		let deviceLabel = map.get("device_label") ?? "";
		if (!deviceId || !deviceLabel) {
			this.ensureSyncDeviceMeta();
			const refreshed = this.db
				.prepare("SELECT key, value FROM qdvl_sync_meta WHERE key IN ('device_id', 'device_label')")
				.all() as Array<{ key: string; value: string }>;
			const refreshedMap = new Map(refreshed.map((r) => [r.key, r.value]));
			deviceId = refreshedMap.get("device_id") ?? makeId("dev");
			deviceLabel = refreshedMap.get("device_label") ?? "LearnHarness 设备";
		}
		return { deviceId, deviceLabel };
	}

	private enqueueOutboxEvent(
		kind: QdvlOutboxEventKind,
		payload: Record<string, unknown>,
		eventId?: string,
		createdAt?: string,
	): void {
		const id = eventId?.trim() || makeId("obx");
		const ts = createdAt?.trim() || nowIso();
		this.db
			.prepare(
				`INSERT OR IGNORE INTO qdvl_outbox (event_id, kind, payload_json, created_at, acked_at)
				 VALUES (?, ?, ?, ?, NULL)`,
			)
			.run(id, kind, JSON.stringify(payload), ts);
	}

	listPendingOutboxEvents(limit = 200): QdvlOutboxEvent[] {
		const safeLimit = Math.max(1, Math.min(2000, Math.round(Number(limit) || 200)));
		const rows = this.db
			.prepare("SELECT * FROM qdvl_outbox WHERE acked_at IS NULL ORDER BY seq ASC LIMIT ?")
			.all(safeLimit) as Record<string, unknown>[];
		return rows.map(rowToOutboxEvent);
	}

	countPendingOutboxEvents(): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS cnt FROM qdvl_outbox WHERE acked_at IS NULL")
			.get() as { cnt?: number } | undefined;
		return Number(row?.cnt ?? 0);
	}

	markOutboxAcked(upToSeq: number): void {
		if (!Number.isFinite(upToSeq) || upToSeq <= 0) return;
		this.db
			.prepare("UPDATE qdvl_outbox SET acked_at = ? WHERE acked_at IS NULL AND seq <= ?")
			.run(nowIso(), Math.floor(upToSeq));
	}

	getPeerCursor(peerDeviceId: string): number {
		const normalized = peerDeviceId.trim();
		if (!normalized) return 0;
		const row = this.db
			.prepare("SELECT last_seq FROM qdvl_peer_cursors WHERE peer_device_id = ?")
			.get(normalized) as { last_seq?: number } | undefined;
		return Number(row?.last_seq ?? 0);
	}

	setPeerCursor(peerDeviceId: string, lastSeq: number, peerLabel?: string): void {
		const normalized = peerDeviceId.trim();
		if (!normalized) return;
		const seq = Math.max(0, Math.floor(Number(lastSeq) || 0));
		const now = nowIso();
		this.db
			.prepare(
				`INSERT INTO qdvl_peer_cursors (peer_device_id, last_seq, peer_label, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(peer_device_id) DO UPDATE SET
				   last_seq = MAX(qdvl_peer_cursors.last_seq, excluded.last_seq),
				   peer_label = COALESCE(excluded.peer_label, qdvl_peer_cursors.peer_label),
				   updated_at = excluded.updated_at`,
			)
			.run(normalized, seq, peerLabel?.trim() || null, now);
	}

	// ─── Persistent Reading Positions ──────────────────────────────────────────

	saveReadingPosition(
		pos: QdvlReadingPositionV2,
		opts?: { fromRemote?: boolean },
	): QdvlReadingPositionV2 {
		const docSha256 = pos.docSha256.trim().toLowerCase();
		if (!docSha256) {
			throw new Error("docSha256 is required to save reading position");
		}
		return this.inTransaction(() => {
			const existing = this.db
				.prepare("SELECT * FROM qdvl_reading_positions WHERE doc_sha256 = ?")
				.get(docSha256) as Record<string, unknown> | undefined;
			const existingRev = existing && typeof existing.revision === "number" ? Number(existing.revision) : 0;
			const existingUpdatedAt = existing && typeof existing.updated_at === "string" ? existing.updated_at : "";

			const deviceInfo = this.getSyncDeviceInfo();
			const updatedAt = pos.updatedAt?.trim() || nowIso();
			const deviceId = pos.deviceId?.trim() || deviceInfo.deviceId;
			const deviceLabel = pos.deviceLabel?.trim() || deviceInfo.deviceLabel;
			const originKeyId =
				pos.originKeyId?.trim() ||
				(existing && typeof existing.origin_key_id === "string" && existing.origin_key_id
					? existing.origin_key_id
					: deviceId);
			const courseSyncId =
				pos.courseSyncId?.trim() ||
				(existing && typeof existing.course_sync_id === "string" ? existing.course_sync_id : "");

			let revision: number;
			if (opts?.fromRemote) {
				const incomingRev =
					typeof pos.revision === "number" && Number.isFinite(pos.revision)
						? Math.max(1, Math.floor(pos.revision))
						: 1;
				if (existing) {
					if (incomingRev < existingRev) {
						return rowToReadingPosition(existing);
					}
					if (incomingRev === existingRev && updatedAt <= existingUpdatedAt) {
						return rowToReadingPosition(existing);
					}
				}
				revision = incomingRev;
			} else {
				revision = existingRev + 1;
			}

			const pageNo = Math.max(1, Math.round(Number(pos.pageNo) || 1));
			const courseId = pos.courseId && pos.courseId.trim() ? pos.courseId.trim() : null;
			const docId = pos.docId && pos.docId.trim() ? pos.docId.trim() : undefined;
			const chapterIndex =
				pos.chapterIndex !== undefined && pos.chapterIndex !== null && Number.isFinite(pos.chapterIndex)
					? Math.round(pos.chapterIndex)
					: undefined;
			const scrollRatio =
				pos.scrollRatio !== undefined && pos.scrollRatio !== null && Number.isFinite(pos.scrollRatio)
					? Number(pos.scrollRatio)
					: undefined;
			const anchorText = pos.anchorText !== undefined ? String(pos.anchorText) : undefined;

			this.db
				.prepare(
					`INSERT INTO qdvl_reading_positions (
						doc_sha256, doc_id, doc_title, course_id, course_sync_id, origin_key_id, revision,
						page_no, chapter_index, scroll_ratio, anchor_text, updated_at, device_id, device_label
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(doc_sha256) DO UPDATE SET
						doc_id = COALESCE(excluded.doc_id, qdvl_reading_positions.doc_id),
						doc_title = excluded.doc_title,
						course_id = COALESCE(excluded.course_id, qdvl_reading_positions.course_id),
						course_sync_id = CASE
							WHEN excluded.course_sync_id != '' THEN excluded.course_sync_id
							ELSE qdvl_reading_positions.course_sync_id
						END,
						origin_key_id = CASE
							WHEN excluded.origin_key_id != '' THEN excluded.origin_key_id
							ELSE qdvl_reading_positions.origin_key_id
						END,
						revision = excluded.revision,
						page_no = excluded.page_no,
						chapter_index = excluded.chapter_index,
						scroll_ratio = excluded.scroll_ratio,
						anchor_text = excluded.anchor_text,
						updated_at = excluded.updated_at,
						device_id = excluded.device_id,
						device_label = excluded.device_label`,
				)
				.run(
					docSha256,
					docId ?? null,
					pos.docTitle,
					courseId,
					courseSyncId,
					originKeyId,
					revision,
					pageNo,
					chapterIndex ?? null,
					scrollRatio ?? null,
					anchorText ?? null,
					updatedAt,
					deviceId,
					deviceLabel,
				);

			const saved: QdvlReadingPositionV2 = {
				docSha256,
				...(docId ? { docId } : {}),
				docTitle: pos.docTitle,
				courseId,
				...(courseSyncId ? { courseSyncId } : {}),
				originKeyId,
				revision,
				pageNo,
				...(chapterIndex !== undefined ? { chapterIndex } : {}),
				...(scrollRatio !== undefined ? { scrollRatio } : {}),
				...(anchorText !== undefined ? { anchorText } : {}),
				updatedAt,
				deviceId,
				deviceLabel,
			};

			if (!opts?.fromRemote) {
				this.enqueueOutboxEvent(
					"reading_pos",
					saved as unknown as Record<string, unknown>,
					makeId("rpos"),
					updatedAt,
				);
			}

			return saved;
		});
	}

	listReadingPositions(courseId?: string): QdvlReadingPositionV2[] {
		const rows = courseId?.trim()
			? (this.db
				.prepare("SELECT * FROM qdvl_reading_positions WHERE course_id = ? ORDER BY updated_at DESC")
				.all(courseId.trim()) as Record<string, unknown>[])
			: (this.db
				.prepare("SELECT * FROM qdvl_reading_positions ORDER BY updated_at DESC")
				.all() as Record<string, unknown>[]);
		return rows.map(rowToReadingPosition);
	}

	// ─── Per-Peer Delivery Acks & LAN Peers (Phase 2A/3) ───────────────────────

	ackPeerDelivery(input: {
		peerKeyId: string;
		originKeyId?: string;
		courseSyncId?: string;
		docSha256: string;
		ackedRevision: number;
		ackedAt?: string;
	}): QdvlPeerDeliveryAck {
		const peerKeyId = input.peerKeyId.trim();
		const originKeyId = (input.originKeyId ?? "").trim();
		const courseSyncId = (input.courseSyncId ?? "").trim();
		const docSha256 = input.docSha256.trim().toLowerCase();
		const ackedRevision = Math.max(1, Math.floor(input.ackedRevision));
		const ackedAt = input.ackedAt?.trim() || nowIso();
		if (!peerKeyId || !docSha256) {
			throw new Error("peerKeyId and docSha256 are required for peer delivery ack");
		}
		this.db
			.prepare(
				`INSERT INTO qdvl_peer_delivery_acks (
					peer_key_id, origin_key_id, course_sync_id, doc_sha256, acked_revision, acked_at
				) VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(peer_key_id, origin_key_id, course_sync_id, doc_sha256) DO UPDATE SET
					acked_revision = MAX(qdvl_peer_delivery_acks.acked_revision, excluded.acked_revision),
					acked_at = CASE
						WHEN excluded.acked_revision >= qdvl_peer_delivery_acks.acked_revision THEN excluded.acked_at
						ELSE qdvl_peer_delivery_acks.acked_at
					END`,
			)
			.run(peerKeyId, originKeyId, courseSyncId, docSha256, ackedRevision, ackedAt);
		return { peerKeyId, originKeyId, courseSyncId, docSha256, ackedRevision, ackedAt };
	}

	getPeerDeliveryAck(
		peerKeyId: string,
		originKeyId: string,
		courseSyncId: string,
		docSha256: string,
	): QdvlPeerDeliveryAck | null {
		const row = this.db
			.prepare(
				`SELECT * FROM qdvl_peer_delivery_acks
				 WHERE peer_key_id = ? AND origin_key_id = ? AND course_sync_id = ? AND doc_sha256 = ?`,
			)
			.get(peerKeyId.trim(), originKeyId.trim(), courseSyncId.trim(), docSha256.trim().toLowerCase()) as
			| Record<string, unknown>
			| undefined;
		if (!row) return null;
		return {
			peerKeyId: String(row.peer_key_id),
			originKeyId: String(row.origin_key_id),
			courseSyncId: String(row.course_sync_id),
			docSha256: String(row.doc_sha256),
			ackedRevision: Number(row.acked_revision),
			ackedAt: String(row.acked_at),
		};
	}

	listPeerDeliveryAcks(peerKeyId?: string): QdvlPeerDeliveryAck[] {
		const rows = peerKeyId?.trim()
			? (this.db
				.prepare("SELECT * FROM qdvl_peer_delivery_acks WHERE peer_key_id = ? ORDER BY acked_at DESC")
				.all(peerKeyId.trim()) as Record<string, unknown>[])
			: (this.db
				.prepare("SELECT * FROM qdvl_peer_delivery_acks ORDER BY acked_at DESC")
				.all() as Record<string, unknown>[]);
		return rows.map((row) => ({
			peerKeyId: String(row.peer_key_id),
			originKeyId: String(row.origin_key_id),
			courseSyncId: String(row.course_sync_id),
			docSha256: String(row.doc_sha256),
			ackedRevision: Number(row.acked_revision),
			ackedAt: String(row.acked_at),
		}));
	}

	upsertLanPeer(input: {
		peerKeyId: string;
		displayName: string;
		certSha256: string;
		paused?: boolean;
		revokedAt?: string | null;
		lastSeenAt?: string | null;
	}): LanPeerRecord {
		const peerKeyId = input.peerKeyId.trim();
		const displayName = input.displayName.trim();
		const certSha256 = input.certSha256.trim();
		if (!peerKeyId || !displayName || !certSha256) {
			throw new Error("peerKeyId, displayName, and certSha256 are required");
		}
		const now = nowIso();
		const normalizedName = displayName.toLowerCase();
		const isGenericName =
			!normalizedName ||
			normalizedName === "learnharness" ||
			normalizedName === "unknown" ||
			normalizedName === "peer";
		if (!input.revokedAt && !isGenericName) {
			this.db
				.prepare(
					"UPDATE lan_peers SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL AND peer_key_id != ? AND LOWER(TRIM(display_name)) = ?",
				)
				.run(now, now, peerKeyId, normalizedName);
		}
		this.db
			.prepare(
				`INSERT INTO lan_peers (
					peer_key_id, display_name, cert_sha256, paused, revoked_at, last_seen_at, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(peer_key_id) DO UPDATE SET
					display_name = excluded.display_name,
					cert_sha256 = excluded.cert_sha256,
					paused = COALESCE(excluded.paused, lan_peers.paused),
					revoked_at = excluded.revoked_at,
					last_seen_at = COALESCE(excluded.last_seen_at, lan_peers.last_seen_at),
					updated_at = excluded.updated_at`,
			)
			.run(
				peerKeyId,
				displayName,
				certSha256,
				input.paused ? 1 : 0,
				input.revokedAt ?? null,
				input.lastSeenAt ?? null,
				now,
				now,
			);
		return this.getLanPeer(peerKeyId)!;
	}

	private rowToLanPeer(row: Record<string, unknown>): LanPeerRecord {
		return {
			peerKeyId: String(row.peer_key_id),
			displayName: String(row.display_name),
			certSha256: String(row.cert_sha256),
			paused: Number(row.paused) === 1,
			revokedAt: row.revoked_at ? String(row.revoked_at) : null,
			lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
			lastHost: row.last_host ? String(row.last_host) : null,
			lastPort: row.last_port !== null && row.last_port !== undefined ? Number(row.last_port) : null,
			lastSyncAt: row.last_sync_at ? String(row.last_sync_at) : null,
			lastSyncSummary: row.last_sync_summary ? String(row.last_sync_summary) : null,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		};
	}

	getLanPeer(peerKeyId: string): LanPeerRecord | null {
		const row = this.db
			.prepare("SELECT * FROM lan_peers WHERE peer_key_id = ?")
			.get(peerKeyId.trim()) as Record<string, unknown> | undefined;
		if (!row) return null;
		return this.rowToLanPeer(row);
	}

	listLanPeers(opts?: { includeRevoked?: boolean }): LanPeerRecord[] {
		const rows = opts?.includeRevoked
			? (this.db.prepare("SELECT * FROM lan_peers ORDER BY updated_at DESC").all() as Record<string, unknown>[])
			: (this.db
				.prepare("SELECT * FROM lan_peers WHERE revoked_at IS NULL ORDER BY updated_at DESC")
				.all() as Record<string, unknown>[]);
		return rows.map((row) => this.rowToLanPeer(row));
	}

	updateLanPeerEndpoint(peerKeyId: string, host: string, port: number): LanPeerRecord | null {
		const now = nowIso();
		this.db
			.prepare("UPDATE lan_peers SET last_host = ?, last_port = ?, last_seen_at = ?, updated_at = ? WHERE peer_key_id = ?")
			.run(host.trim(), Math.trunc(port), now, now, peerKeyId.trim());
		return this.getLanPeer(peerKeyId);
	}

	recordLanPeerSyncResult(peerKeyId: string, summary: string, syncedAt = nowIso()): LanPeerRecord | null {
		const now = nowIso();
		this.db
			.prepare("UPDATE lan_peers SET last_sync_at = ?, last_sync_summary = ?, last_seen_at = ?, updated_at = ? WHERE peer_key_id = ?")
			.run(syncedAt, summary, syncedAt, now, peerKeyId.trim());
		return this.getLanPeer(peerKeyId);
	}

	setLanPeerPaused(peerKeyId: string, paused: boolean): LanPeerRecord | null {
		this.db
			.prepare("UPDATE lan_peers SET paused = ?, updated_at = ? WHERE peer_key_id = ?")
			.run(paused ? 1 : 0, nowIso(), peerKeyId.trim());
		return this.getLanPeer(peerKeyId);
	}

	revokeLanPeer(peerKeyId: string, revokedAt = nowIso()): LanPeerRecord | null {
		this.db
			.prepare("UPDATE lan_peers SET revoked_at = ?, updated_at = ? WHERE peer_key_id = ?")
			.run(revokedAt, nowIso(), peerKeyId.trim());
		return this.getLanPeer(peerKeyId);
	}

	deduplicateLanPeers(opts?: { selfPeerKeyId?: string; preferredPeerKeyIds?: string[] }): number {
		const now = nowIso();
		let revokedCount = 0;
		const selfId = opts?.selfPeerKeyId?.trim();
		if (selfId) {
			const res = this.db
				.prepare("UPDATE lan_peers SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL AND peer_key_id = ?")
				.run(now, now, selfId);
			revokedCount += Number(res.changes ?? 0);
		}
		const active = this.listLanPeers({ includeRevoked: false });
		const preferredSet = new Set((opts?.preferredPeerKeyIds ?? []).map((id) => id.trim()).filter(Boolean));
		const byName = new Map<string, LanPeerRecord[]>();
		for (const peer of active) {
			const key = peer.displayName.trim().toLowerCase();
			if (!key || key === "learnharness" || key === "unknown" || key === "peer") continue;
			const list = byName.get(key) ?? [];
			list.push(peer);
			byName.set(key, list);
		}
		for (const group of byName.values()) {
			if (group.length <= 1) continue;
			group.sort((a, b) => {
				const aPref = preferredSet.has(a.peerKeyId) ? 1 : 0;
				const bPref = preferredSet.has(b.peerKeyId) ? 1 : 0;
				if (aPref !== bPref) return bPref - aPref;
				const aSync = a.lastSyncAt ?? "";
				const bSync = b.lastSyncAt ?? "";
				if (aSync !== bSync) return bSync.localeCompare(aSync);
				const aSeen = a.lastSeenAt ?? "";
				const bSeen = b.lastSeenAt ?? "";
				if (aSeen !== bSeen) return bSeen.localeCompare(aSeen);
				return b.updatedAt.localeCompare(a.updatedAt);
			});
			for (const dup of group.slice(1)) {
				const res = this.db
					.prepare("UPDATE lan_peers SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL AND peer_key_id = ?")
					.run(now, now, dup.peerKeyId);
				revokedCount += Number(res.changes ?? 0);
			}
		}
		return revokedCount;
	}

	setLanCourseGrant(peerKeyId: string, courseSyncId: string, allowed: boolean): LanCourseGrantRecord {
		const now = nowIso();
		this.db
			.prepare(
				`INSERT INTO lan_course_grants (peer_key_id, course_sync_id, allowed, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(peer_key_id, course_sync_id) DO UPDATE SET
					allowed = excluded.allowed,
					updated_at = excluded.updated_at`,
			)
			.run(peerKeyId.trim(), courseSyncId.trim(), allowed ? 1 : 0, now);
		return {
			peerKeyId: peerKeyId.trim(),
			courseSyncId: courseSyncId.trim(),
			allowed,
			updatedAt: now,
		};
	}

	listLanCourseGrants(peerKeyId?: string): LanCourseGrantRecord[] {
		const rows = peerKeyId?.trim()
			? (this.db
				.prepare("SELECT * FROM lan_course_grants WHERE peer_key_id = ? ORDER BY course_sync_id ASC")
				.all(peerKeyId.trim()) as Record<string, unknown>[])
			: (this.db
				.prepare("SELECT * FROM lan_course_grants ORDER BY peer_key_id ASC, course_sync_id ASC")
				.all() as Record<string, unknown>[]);
		return rows.map((row) => ({
			peerKeyId: String(row.peer_key_id),
			courseSyncId: String(row.course_sync_id),
			allowed: Number(row.allowed) === 1,
			updatedAt: String(row.updated_at),
		}));
	}

	isLanCourseAllowed(peerKeyId: string, courseSyncId: string): boolean {
		const row = this.db
			.prepare("SELECT allowed FROM lan_course_grants WHERE peer_key_id = ? AND course_sync_id = ?")
			.get(peerKeyId.trim(), courseSyncId.trim()) as { allowed?: number } | undefined;
		return row ? Number(row.allowed) === 1 : false;
	}

	// ─── Workspaces ────────────────────────────────────────────────────────────

	private countWorkspaceQuestions(workspaceId: string): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS cnt FROM qdvl_questions WHERE workspace_id = ?")
			.get(workspaceId) as { cnt?: number } | undefined;
		return Number(row?.cnt ?? 0);
	}

	getWorkspace(id: string): QdvlWorkspace | null {
		const row = this.db
			.prepare("SELECT * FROM qdvl_workspaces WHERE id = ?")
			.get(id) as Record<string, unknown> | undefined;
		return row ? rowToWorkspace(row) : null;
	}

	getOrCreateWorkspace(courseId: string, examId?: string | null, title?: string): QdvlWorkspace {
		const normalizedCourseId = courseId.trim();
		if (!normalizedCourseId) {
			throw new Error("courseId is required");
		}
		const normalizedExamId = examId && examId.trim() ? examId.trim() : null;

		return this.inTransaction(() => {
			// Always prefer the single unified course-level workspace (exam_id IS NULL).
			const courseRow = this.db
				.prepare(
					"SELECT * FROM qdvl_workspaces WHERE course_id = ? AND COALESCE(exam_id, '') = ''",
				)
				.get(normalizedCourseId) as Record<string, unknown> | undefined;

			if (courseRow) {
				const courseWs = rowToWorkspace(courseRow);
				if (!normalizedExamId || this.countWorkspaceQuestions(courseWs.id) > 0) {
					return courseWs;
				}
				// Legacy fallback: course-level workspace has 0 questions, check if a
				// legacy (courseId, examId) workspace already holds imported questions.
				const legacyRow = this.db
					.prepare(
						"SELECT * FROM qdvl_workspaces WHERE course_id = ? AND COALESCE(exam_id, '') = ?",
					)
					.get(normalizedCourseId, normalizedExamId) as Record<string, unknown> | undefined;
				if (legacyRow) {
					const legacyWs = rowToWorkspace(legacyRow);
					if (this.countWorkspaceQuestions(legacyWs.id) > 0) {
						return legacyWs;
					}
				}
				return courseWs;
			}

			// No course-level workspace yet: check legacy (courseId, examId) workspace with questions first.
			if (normalizedExamId) {
				const legacyRow = this.db
					.prepare(
						"SELECT * FROM qdvl_workspaces WHERE course_id = ? AND COALESCE(exam_id, '') = ?",
					)
					.get(normalizedCourseId, normalizedExamId) as Record<string, unknown> | undefined;
				if (legacyRow) {
					const legacyWs = rowToWorkspace(legacyRow);
					if (this.countWorkspaceQuestions(legacyWs.id) > 0) {
						return legacyWs;
					}
				}
			}

			const id = makeId("qws");
			const now = nowIso();
			this.db
				.prepare(
					`INSERT INTO qdvl_workspaces (id, course_id, exam_id, title, created_at, updated_at)
					 VALUES (?, ?, NULL, ?, ?, ?)`,
				)
				.run(id, normalizedCourseId, (title ?? "").trim(), now, now);
			return {
				id,
				courseId: normalizedCourseId,
				examId: null,
				title: (title ?? "").trim(),
				createdAt: now,
				updatedAt: now,
			};
		});
	}

	listWorkspaces(courseId?: string): QdvlWorkspace[] {
		const rows = courseId?.trim()
			? (this.db
				.prepare("SELECT * FROM qdvl_workspaces WHERE course_id = ? ORDER BY updated_at DESC")
				.all(courseId.trim()) as Record<string, unknown>[])
			: (this.db
				.prepare("SELECT * FROM qdvl_workspaces ORDER BY updated_at DESC")
				.all() as Record<string, unknown>[]);
		return rows.map(rowToWorkspace);
	}

	// ─── Import Confirmation ───────────────────────────────────────────────────

	confirmImport(workspaceId: string, preview: QdvlImportPreview): QdvlConfirmImportResult {
		const ws = this.getWorkspace(workspaceId);
		if (!ws) {
			throw new Error(`Workspace not found: ${workspaceId}`);
		}

		return this.inTransaction(() => {
			const now = nowIso();
			const bankRevId = makeId("rev");

			this.db
				.prepare(
					`INSERT INTO qdvl_bank_revs (id, workspace_id, import_hash, declared_count, counts_json, anomalies_json, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					bankRevId,
					workspaceId,
					preview.importHash,
					preview.declaredCount ?? null,
					JSON.stringify(preview.counts),
					JSON.stringify(preview.anomalies),
					now,
				);

			// Index existing questions in this workspace by fingerprint so re-imports
			// preserve question IDs, attempts, mastery, decisions, and pinned evidence.
			const existingRows = this.db
				.prepare("SELECT id, fingerprint FROM qdvl_questions WHERE workspace_id = ?")
				.all(workspaceId) as Array<{ id: string; fingerprint: string }>;
			const existingByFp = new Map<string, string[]>();
			for (const r of existingRows) {
				const list = existingByFp.get(r.fingerprint) ?? [];
				list.push(r.id);
				existingByFp.set(r.fingerprint, list);
			}
			const claimedIds = new Set<string>();

			const insertQuestionStmt = this.db.prepare(
				`INSERT INTO qdvl_questions (
					id, workspace_id, bank_rev_id, seq, section, original_no,
					line_start, line_end, raw, stem, type, fingerprint,
					status, status_reason, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const updateQuestionStmt = this.db.prepare(
				`UPDATE qdvl_questions SET
					bank_rev_id = ?, seq = ?, section = ?, original_no = ?,
					line_start = ?, line_end = ?, raw = ?, stem = ?, type = ?,
					status = ?, status_reason = ?, updated_at = ?
				 WHERE id = ?`,
			);
			const deleteOptionsStmt = this.db.prepare("DELETE FROM qdvl_options WHERE question_id = ?");
			const insertOptionStmt = this.db.prepare(
				`INSERT INTO qdvl_options (question_id, id, label, text, position)
				 VALUES (?, ?, ?, ?, ?)`,
			);
			const deleteClaimsStmt = this.db.prepare("DELETE FROM qdvl_claims WHERE question_id = ?");
			const insertClaimStmt = this.db.prepare(
				`INSERT INTO qdvl_claims (question_id, id, kind, raw_key, option_ids_json, rationale, section, original_no)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const hasDecisionStmt = this.db.prepare(
				"SELECT id, policy FROM qdvl_decisions WHERE question_id = ? ORDER BY confirmed_at DESC, rowid DESC LIMIT 1",
			);
			const insertDecisionStmt = this.db.prepare(
				`INSERT INTO qdvl_decisions (id, question_id, policy, claim_id, option_ids_json, rationale, confirmed_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			);

			for (let seq = 0; seq < preview.questions.length; seq++) {
				const q = preview.questions[seq]!;
				const fpCandidates = existingByFp.get(q.fingerprint) ?? [];
				let questionId: string | null = null;
				for (const candId of fpCandidates) {
					if (!claimedIds.has(candId)) {
						questionId = candId;
						claimedIds.add(candId);
						break;
					}
				}

				if (questionId) {
					const existingDec = hasDecisionStmt.get(questionId) as { id: string; policy: string } | undefined;
					const effectiveStatus: QdvlQuestionStatus = existingDec
						? (existingDec.policy === "practice_only" ? "practice_only" : "gradable")
						: q.status;
					updateQuestionStmt.run(
						bankRevId,
						seq,
						q.section,
						q.originalNo,
						q.lineStart,
						q.lineEnd,
						q.raw,
						q.stem,
						q.type,
						effectiveStatus,
						effectiveStatus === q.status ? (q.statusReason ?? null) : null,
						now,
						questionId,
					);
					deleteOptionsStmt.run(questionId);
					deleteClaimsStmt.run(questionId);
				} else {
					questionId = makeId("q");
					insertQuestionStmt.run(
						questionId,
						workspaceId,
						bankRevId,
						seq,
						q.section,
						q.originalNo,
						q.lineStart,
						q.lineEnd,
						q.raw,
						q.stem,
						q.type,
						q.fingerprint,
						q.status,
						q.statusReason ?? null,
						now,
						now,
					);
				}

				for (const opt of q.options) {
					insertOptionStmt.run(questionId, opt.id, opt.label, opt.text, opt.position);
				}

				for (const claim of q.claims) {
					insertClaimStmt.run(
						questionId,
						claim.id,
						claim.kind,
						claim.rawKey,
						JSON.stringify(claim.optionIds),
						claim.rationale ?? "",
						claim.section ?? null,
						claim.originalNo ?? null,
					);
				}

				// CRITICAL INVARIANT: Auto-create confirmed decisions ONLY for
				// `status === "gradable"` questions (never for needs_review/conflicts/practice_only/unparsed).
				if (q.status === "gradable") {
					const existingDec = hasDecisionStmt.get(questionId) as { id: string } | undefined;
					if (!existingDec) {
						const primaryClaim =
							q.claims.find((c) => c.kind === "school_key")
							?? q.claims.find((c) => c.kind === "personal_review")
							?? q.claims.find((c) => c.kind === "inline_key")
							?? q.claims[0];
						if (primaryClaim && primaryClaim.optionIds.length > 0) {
							const policy: QdvlDecision["policy"] =
								primaryClaim.kind === "personal_review" ? "personal_review" : "school_key";
							insertDecisionStmt.run(
								makeId("dec"),
								questionId,
								policy,
								primaryClaim.id,
								JSON.stringify(primaryClaim.optionIds),
								primaryClaim.rationale ?? null,
								now,
							);
						}
					}
				}
			}

			this.db
				.prepare("UPDATE qdvl_workspaces SET updated_at = ? WHERE id = ?")
				.run(now, workspaceId);

			const bankRev: QdvlBankRev = {
				id: bankRevId,
				workspaceId,
				importHash: preview.importHash,
				declaredCount: preview.declaredCount ?? null,
				counts: preview.counts,
				anomalies: preview.anomalies,
				createdAt: now,
			};

			return {
				bankRev,
				workspaceId,
				importedCount: preview.questions.length,
				counts: preview.counts,
				anomalies: preview.anomalies,
			};
		});
	}

	getLatestBankRev(workspaceId: string): QdvlBankRev | null {
		const row = this.db
			.prepare("SELECT * FROM qdvl_bank_revs WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
			.get(workspaceId) as Record<string, unknown> | undefined;
		return row ? rowToBankRev(row) : null;
	}

	// ─── Questions ─────────────────────────────────────────────────────────────

	private hydrateQuestionRow(row: Record<string, unknown>): QdvlQuestionRecord {
		const questionId = String(row.id);
		const optRows = this.db
			.prepare("SELECT * FROM qdvl_options WHERE question_id = ? ORDER BY position ASC")
			.all(questionId) as Record<string, unknown>[];
		const claimRows = this.db
			.prepare("SELECT * FROM qdvl_claims WHERE question_id = ? ORDER BY rowid ASC")
			.all(questionId) as Record<string, unknown>[];
		const decRow = this.db
			.prepare("SELECT * FROM qdvl_decisions WHERE question_id = ? ORDER BY confirmed_at DESC, rowid DESC LIMIT 1")
			.get(questionId) as Record<string, unknown> | undefined;
		const masteryRow = this.db
			.prepare("SELECT * FROM qdvl_mastery WHERE question_id = ?")
			.get(questionId) as Record<string, unknown> | undefined;

		return {
			id: questionId,
			workspaceId: String(row.workspace_id),
			bankRevId: String(row.bank_rev_id),
			section: String(row.section ?? ""),
			originalNo: String(row.original_no ?? ""),
			lineStart: Number(row.line_start ?? 0),
			lineEnd: Number(row.line_end ?? 0),
			raw: String(row.raw),
			stem: String(row.stem),
			type: String(row.type) as QdvlQuestionType,
			fingerprint: String(row.fingerprint),
			status: String(row.status) as QdvlQuestionStatus,
			...(row.status_reason ? { statusReason: String(row.status_reason) } : {}),
			options: optRows.map(rowToOption),
			claims: claimRows.map(rowToClaim),
			decision: decRow ? rowToDecision(decRow) : null,
			mastery: masteryRow ? rowToMastery(masteryRow) : null,
		};
	}

	getQuestion(questionId: string): QdvlQuestionRecord | null {
		const row = this.db
			.prepare("SELECT * FROM qdvl_questions WHERE id = ?")
			.get(questionId) as Record<string, unknown> | undefined;
		return row ? this.hydrateQuestionRow(row) : null;
	}

	listQuestions(workspaceId: string): QdvlQuestionRecord[] {
		const latestRev = this.getLatestBankRev(workspaceId);
		if (!latestRev) return [];

		const qRows = this.db
			.prepare("SELECT * FROM qdvl_questions WHERE workspace_id = ? AND bank_rev_id = ? ORDER BY seq ASC")
			.all(workspaceId, latestRev.id) as Record<string, unknown>[];
		if (qRows.length === 0) return [];

		// Batch-load options, claims, decisions, and mastery for this workspace.
		const optMap = new Map<string, QdvlOption[]>();
		const optRows = this.db
			.prepare(
				`SELECT o.* FROM qdvl_options o
				 JOIN qdvl_questions q ON q.id = o.question_id
				 WHERE q.workspace_id = ? AND q.bank_rev_id = ?
				 ORDER BY o.position ASC`,
			)
			.all(workspaceId, latestRev.id) as Record<string, unknown>[];
		for (const r of optRows) {
			const qid = String(r.question_id);
			const arr = optMap.get(qid) ?? [];
			arr.push(rowToOption(r));
			optMap.set(qid, arr);
		}

		const claimMap = new Map<string, QdvlClaim[]>();
		const claimRows = this.db
			.prepare(
				`SELECT c.* FROM qdvl_claims c
				 JOIN qdvl_questions q ON q.id = c.question_id
				 WHERE q.workspace_id = ? AND q.bank_rev_id = ?
				 ORDER BY c.rowid ASC`,
			)
			.all(workspaceId, latestRev.id) as Record<string, unknown>[];
		for (const r of claimRows) {
			const qid = String(r.question_id);
			const arr = claimMap.get(qid) ?? [];
			arr.push(rowToClaim(r));
			claimMap.set(qid, arr);
		}

		const decMap = new Map<string, QdvlDecision>();
		const decRows = this.db
			.prepare(
				`SELECT d.* FROM qdvl_decisions d
				 JOIN qdvl_questions q ON q.id = d.question_id
				 WHERE q.workspace_id = ? AND q.bank_rev_id = ?
				 ORDER BY d.confirmed_at ASC, d.rowid ASC`,
			)
			.all(workspaceId, latestRev.id) as Record<string, unknown>[];
		for (const r of decRows) {
			// Ascending order means the last write per question_id is the latest decision.
			decMap.set(String(r.question_id), rowToDecision(r));
		}

		const masteryMap = new Map<string, QdvlMasteryRecord>();
		const masteryRows = this.db
			.prepare(
				`SELECT m.* FROM qdvl_mastery m
				 JOIN qdvl_questions q ON q.id = m.question_id
				 WHERE q.workspace_id = ? AND q.bank_rev_id = ?`,
			)
			.all(workspaceId, latestRev.id) as Record<string, unknown>[];
		for (const r of masteryRows) {
			masteryMap.set(String(r.question_id), rowToMastery(r));
		}

		return qRows.map((row) => {
			const questionId = String(row.id);
			return {
				id: questionId,
				workspaceId: String(row.workspace_id),
				bankRevId: String(row.bank_rev_id),
				section: String(row.section ?? ""),
				originalNo: String(row.original_no ?? ""),
				lineStart: Number(row.line_start ?? 0),
				lineEnd: Number(row.line_end ?? 0),
				raw: String(row.raw),
				stem: String(row.stem),
				type: String(row.type) as QdvlQuestionType,
				fingerprint: String(row.fingerprint),
				status: String(row.status) as QdvlQuestionStatus,
				...(row.status_reason ? { statusReason: String(row.status_reason) } : {}),
				options: optMap.get(questionId) ?? [],
				claims: claimMap.get(questionId) ?? [],
				decision: decMap.get(questionId) ?? null,
				mastery: masteryMap.get(questionId) ?? null,
			};
		});
	}

	// ─── Decisions ─────────────────────────────────────────────────────────────

	upsertDecision(
		questionId: string,
		input: QdvlUpsertDecisionInput,
		opts?: { fromRemote?: boolean },
	): QdvlUpsertDecisionResult {
		return this.inTransaction(() => {
			const question = this.getQuestion(questionId);
			if (!question) {
				throw new Error(`Question not found: ${questionId}`);
			}

			const previousDecision = question.decision ?? null;
			const attemptCountRow = this.db
				.prepare("SELECT COUNT(*) AS cnt FROM qdvl_attempts WHERE question_id = ?")
				.get(questionId) as { cnt?: number } | undefined;
			const affectedAttemptsCount = Number(attemptCountRow?.cnt ?? 0);

			let resolvedOptionIds: string[] = [];
			let resolvedRationale = input.rationale;
			let resolvedClaimId = input.claimId ?? null;
			let nextStatus: QdvlQuestionStatus;

			if (input.policy === "practice_only") {
				resolvedOptionIds = [];
				nextStatus = "practice_only";
			} else {
				const validOptIds = new Set(question.options.map((o) => o.id));
				if (Array.isArray(input.optionIds) && input.optionIds.length > 0) {
					resolvedOptionIds = input.optionIds.map((id) => String(id).trim()).filter(Boolean);
				} else if (resolvedClaimId) {
					const matchedClaim = question.claims.find((c) => c.id === resolvedClaimId);
					if (!matchedClaim) {
						throw new Error(`Claim not found on question: ${resolvedClaimId}`);
					}
					resolvedOptionIds = [...matchedClaim.optionIds];
					if (resolvedRationale === undefined && matchedClaim.rationale) {
						resolvedRationale = matchedClaim.rationale;
					}
				} else if (input.policy === "school_key" || input.policy === "personal_review") {
					const matchedClaim = question.claims.find((c) => c.kind === input.policy);
					if (matchedClaim) {
						resolvedClaimId = matchedClaim.id;
						resolvedOptionIds = [...matchedClaim.optionIds];
						if (resolvedRationale === undefined && matchedClaim.rationale) {
							resolvedRationale = matchedClaim.rationale;
						}
					}
				}

				if (resolvedOptionIds.length === 0) {
					throw new Error("A confirmed gradable decision requires at least one valid optionId");
				}
				for (const optId of resolvedOptionIds) {
					if (!validOptIds.has(optId)) {
						throw new Error(`Option "${optId}" does not exist on question ${questionId}`);
					}
				}
				nextStatus = "gradable";
			}

			const now = nowIso();
			const decisionId = makeId("dec");
			this.db
				.prepare(
					`INSERT INTO qdvl_decisions (id, question_id, policy, claim_id, option_ids_json, rationale, confirmed_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					decisionId,
					questionId,
					input.policy,
					resolvedClaimId,
					JSON.stringify(resolvedOptionIds),
					resolvedRationale ?? null,
					now,
				);

			this.db
				.prepare("UPDATE qdvl_questions SET status = ?, status_reason = NULL, updated_at = ? WHERE id = ?")
				.run(nextStatus, now, questionId);

			const decision: QdvlDecision = {
				id: decisionId,
				questionId,
				policy: input.policy,
				claimId: resolvedClaimId,
				optionIds: resolvedOptionIds,
				...(resolvedRationale !== undefined ? { rationale: resolvedRationale } : {}),
				confirmedAt: now,
			};

			if (!opts?.fromRemote) {
				const ws = this.getWorkspace(question.workspaceId);
				const deviceInfo = this.getSyncDeviceInfo();
				this.enqueueOutboxEvent(
					"decision",
					{
						courseId: ws?.courseId ?? null,
						workspaceId: question.workspaceId,
						questionId,
						questionFingerprint: question.fingerprint,
						decisionId,
						policy: input.policy,
						claimId: resolvedClaimId,
						optionIds: resolvedOptionIds,
						...(resolvedRationale !== undefined ? { rationale: resolvedRationale } : {}),
						confirmedAt: now,
						deviceId: deviceInfo.deviceId,
					},
					decisionId,
					now,
				);
			}

			return {
				decision,
				previousDecision,
				affectedAttemptsCount,
				status: nextStatus,
			};
		});
	}

	// ─── Attempts & Mastery ────────────────────────────────────────────────────

	listAttempts(questionId: string): QdvlAttempt[] {
		const rows = this.db
			.prepare("SELECT * FROM qdvl_attempts WHERE question_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(questionId) as Record<string, unknown>[];
		return rows.map(rowToAttempt);
	}

	submitAttempt(
		input: QdvlSubmitAttemptInput,
		opts?: { fromRemote?: boolean },
	): QdvlSubmitAttemptResult {
		const eventId = input.eventId.trim();
		if (!eventId) {
			throw new Error("eventId is required for idempotent attempt submission");
		}

		return this.inTransaction(() => {
			const question = this.getQuestion(input.questionId);
			if (!question) {
				throw new Error(`Question not found: ${input.questionId}`);
			}
			const workspaceId = input.workspaceId?.trim() || question.workspaceId;

			// Idempotency check: if (workspaceId, eventId) already exists, return exact stored attempt + mastery!
			const existingRow = this.db
				.prepare("SELECT * FROM qdvl_attempts WHERE workspace_id = ? AND event_id = ?")
				.get(workspaceId, eventId) as Record<string, unknown> | undefined;
			if (existingRow) {
				const attempt = rowToAttempt(existingRow);
				const masteryRow = this.db
					.prepare("SELECT * FROM qdvl_mastery WHERE question_id = ?")
					.get(attempt.questionId) as Record<string, unknown> | undefined;
				const mastery = masteryRow
					? rowToMastery(masteryRow)
					: projectMasteryFromAttempts(attempt.questionId, this.listAttempts(attempt.questionId));
				return { attempt, mastery, deduplicated: true };
			}

			const createdAt = input.createdAt?.trim() || nowIso();
			const choiceIds = Array.isArray(input.choiceIds) ? input.choiceIds.map(String) : [];
			const hintLevel = Math.max(0, Math.round(Number(input.hintLevel ?? 0)));

			const grade = gradeQdvlAttempt(question, question.decision, choiceIds);
			const decisionId = question.decision?.id ?? null;

			this.db
				.prepare(
					`INSERT INTO qdvl_attempts (
						event_id, workspace_id, question_id, choice_ids_json,
						is_correct, gradable, hint_level, error_tag, confidence,
						active_ms, decision_id, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					eventId,
					workspaceId,
					question.id,
					JSON.stringify(choiceIds),
					grade.isCorrect === null ? null : grade.isCorrect ? 1 : 0,
					grade.gradable ? 1 : 0,
					hintLevel,
					input.errorTag ?? null,
					input.confidence ?? null,
					input.activeMs !== undefined ? Math.max(0, Math.round(input.activeMs)) : null,
					decisionId,
					createdAt,
				);

			const attempt: QdvlAttempt = {
				eventId,
				workspaceId,
				questionId: question.id,
				choiceIds,
				isCorrect: grade.isCorrect,
				gradable: grade.gradable,
				hintLevel,
				...(input.errorTag ? { errorTag: input.errorTag } : {}),
				...(input.confidence ? { confidence: input.confidence } : {}),
				...(input.activeMs !== undefined ? { activeMs: Math.max(0, Math.round(input.activeMs)) } : {}),
				decisionId,
				createdAt,
			};

			const allAttempts = this.listAttempts(question.id);
			const mastery = projectMasteryFromAttempts(question.id, allAttempts, createdAt);
			this.upsertMasteryRow(mastery);

			if (!opts?.fromRemote) {
				const ws = this.getWorkspace(workspaceId);
				const deviceInfo = this.getSyncDeviceInfo();
				this.enqueueOutboxEvent(
					"attempt",
					{
						courseId: ws?.courseId ?? null,
						workspaceId,
						questionId: question.id,
						questionFingerprint: question.fingerprint,
						eventId,
						choiceIds,
						isCorrect: grade.isCorrect,
						gradable: grade.gradable,
						hintLevel,
						...(input.errorTag ? { errorTag: input.errorTag } : {}),
						...(input.confidence ? { confidence: input.confidence } : {}),
						...(input.activeMs !== undefined ? { activeMs: Math.max(0, Math.round(input.activeMs)) } : {}),
						decisionId,
						createdAt,
						deviceId: deviceInfo.deviceId,
					},
					eventId,
					createdAt,
				);
			}

			return { attempt, mastery, deduplicated: false };
		});
	}

	private upsertMasteryRow(mastery: QdvlMasteryRecord): void {
		this.db
			.prepare(
				`INSERT INTO qdvl_mastery (
					question_id, recognition_score, recall_score, explanation_score,
					level, correct_streak, wrong_count, last_error_tag, due_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(question_id) DO UPDATE SET
					recognition_score = excluded.recognition_score,
					recall_score = excluded.recall_score,
					explanation_score = excluded.explanation_score,
					level = excluded.level,
					correct_streak = excluded.correct_streak,
					wrong_count = excluded.wrong_count,
					last_error_tag = excluded.last_error_tag,
					due_at = excluded.due_at,
					updated_at = excluded.updated_at`,
			)
			.run(
				mastery.questionId,
				mastery.recognitionScore,
				mastery.recallScore,
				mastery.explanationScore,
				mastery.level,
				mastery.correctStreak,
				mastery.wrongCount,
				mastery.lastErrorTag ?? null,
				mastery.dueAt ?? null,
				mastery.updatedAt,
			);
	}

	// ─── Pinned Evidence Links ─────────────────────────────────────────────────

	pinEvidenceLink(
		workspaceId: string,
		questionId: string,
		link: {
			docSha256: string;
			docTitle: string;
			locatorKind: "figure" | "page";
			figureRelPath?: string;
			pageNo: number | null;
			caption: string;
			sourceLabel: QdvlSourceLabel;
		},
		opts?: { fromRemote?: boolean },
	): QdvlPinnedEvidenceLink {
		const sha = link.docSha256.trim().toLowerCase();
		if (!sha) throw new Error("docSha256 is required to pin evidence");

		return this.inTransaction(() => {
			const now = nowIso();
			const relPath = link.figureRelPath?.trim() || null;
			const pageNo = link.pageNo ?? null;

			const existing = this.db
				.prepare(
					`SELECT * FROM qdvl_evidence_links
					 WHERE workspace_id = ? AND question_id = ? AND doc_sha256 = ?
					   AND locator_kind = ? AND COALESCE(figure_rel_path, '') = ?
					   AND COALESCE(page_no, -1) = ?
					 LIMIT 1`,
				)
				.get(workspaceId, questionId, sha, link.locatorKind, relPath ?? "", pageNo ?? -1) as
				| Record<string, unknown>
				| undefined;

			let savedLink: QdvlPinnedEvidenceLink;
			if (existing) {
				const existingId = String(existing.id);
				this.db
					.prepare(
						`UPDATE qdvl_evidence_links
						 SET doc_title = ?, caption = ?, source_label = ?, created_at = ?
						 WHERE id = ?`,
					)
					.run(link.docTitle, link.caption, link.sourceLabel, now, existingId);
				const updated = this.db
					.prepare("SELECT * FROM qdvl_evidence_links WHERE id = ?")
					.get(existingId) as Record<string, unknown>;
				savedLink = rowToPinnedEvidence(updated);
			} else {
				const id = makeId("evl");
				this.db
					.prepare(
						`INSERT INTO qdvl_evidence_links (
							id, workspace_id, question_id, doc_sha256, doc_title,
							locator_kind, figure_rel_path, page_no, caption, source_label, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						id,
						workspaceId,
						questionId,
						sha,
						link.docTitle,
						link.locatorKind,
						relPath,
						pageNo,
						link.caption,
						link.sourceLabel,
						now,
					);

				savedLink = {
					id,
					workspaceId,
					questionId,
					docSha256: sha,
					docTitle: link.docTitle,
					locatorKind: link.locatorKind,
					...(relPath ? { figureRelPath: relPath } : {}),
					pageNo,
					caption: link.caption,
					sourceLabel: link.sourceLabel,
					createdAt: now,
				};
			}

			if (!opts?.fromRemote) {
				const ws = this.getWorkspace(workspaceId);
				const qRow = this.db
					.prepare("SELECT fingerprint FROM qdvl_questions WHERE id = ?")
					.get(questionId) as { fingerprint?: string } | undefined;
				const deviceInfo = this.getSyncDeviceInfo();
				this.enqueueOutboxEvent(
					"evidence_pin",
					{
						courseId: ws?.courseId ?? null,
						workspaceId,
						questionId,
						questionFingerprint: qRow?.fingerprint ?? null,
						docSha256: savedLink.docSha256,
						docTitle: savedLink.docTitle,
						locatorKind: savedLink.locatorKind,
						...(savedLink.figureRelPath ? { figureRelPath: savedLink.figureRelPath } : {}),
						pageNo: savedLink.pageNo,
						caption: savedLink.caption,
						sourceLabel: savedLink.sourceLabel,
						createdAt: savedLink.createdAt,
						deviceId: deviceInfo.deviceId,
					},
					makeId("out_pin"),
					now,
				);
			}

			return savedLink;
		});
	}

	unpinEvidenceLink(workspaceId: string, questionId: string, linkId: string): boolean {
		const info = this.db
			.prepare("DELETE FROM qdvl_evidence_links WHERE id = ? AND workspace_id = ? AND question_id = ?")
			.run(linkId, workspaceId, questionId);
		return Number(info.changes ?? 0) > 0;
	}

	listPinnedEvidence(workspaceId: string, questionId: string): QdvlPinnedEvidenceLink[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM qdvl_evidence_links
				 WHERE workspace_id = ? AND question_id = ?
				 ORDER BY created_at DESC, rowid DESC`,
			)
			.all(workspaceId, questionId) as Record<string, unknown>[];
		return rows.map(rowToPinnedEvidence);
	}

	// ─── Checkpoints ───────────────────────────────────────────────────────────

	saveCheckpoint(
		checkpoint: Omit<QdvlCheckpoint, "updatedAt"> & { updatedAt?: string },
		opts?: { fromRemote?: boolean },
	): QdvlCheckpoint {
		return this.inTransaction(() => {
			const existingRow = this.db
				.prepare("SELECT revision FROM qdvl_checkpoints WHERE workspace_id = ?")
				.get(checkpoint.workspaceId) as { revision?: number } | undefined;
			const existingRevision = existingRow ? Number(existingRow.revision ?? 1) : 0;

			const deviceInfo = this.getSyncDeviceInfo();
			const updatedAt = checkpoint.updatedAt ?? nowIso();
			const deviceId = checkpoint.deviceId?.trim() || deviceInfo.deviceId;
			const incomingRev =
				typeof checkpoint.revision === "number" && Number.isFinite(checkpoint.revision)
					? Math.max(1, Math.round(checkpoint.revision))
					: undefined;
			const revision = opts?.fromRemote
				? (incomingRev ?? Math.max(1, existingRevision + 1))
				: Math.max(existingRevision + 1, incomingRev ?? 1);
			const baseSeq =
				checkpoint.baseSeq !== undefined && checkpoint.baseSeq !== null && Number.isFinite(checkpoint.baseSeq)
					? Math.floor(checkpoint.baseSeq)
					: undefined;
			const hintLevel = Math.max(0, Math.round(checkpoint.hintLevel));
			const draftChoiceIds = checkpoint.draftChoiceIds ?? [];
			const draftNote = checkpoint.draftNote ?? "";

			this.db
				.prepare(
					`INSERT INTO qdvl_checkpoints (
						workspace_id, current_question_id, mode, step, masked,
						hint_level, draft_choice_ids_json, draft_note, updated_at,
						revision, device_id, base_seq
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(workspace_id) DO UPDATE SET
						current_question_id = excluded.current_question_id,
						mode = excluded.mode,
						step = excluded.step,
						masked = excluded.masked,
						hint_level = excluded.hint_level,
						draft_choice_ids_json = excluded.draft_choice_ids_json,
						draft_note = excluded.draft_note,
						updated_at = excluded.updated_at,
						revision = excluded.revision,
						device_id = excluded.device_id,
						base_seq = excluded.base_seq`,
				)
				.run(
					checkpoint.workspaceId,
					checkpoint.currentQuestionId ?? null,
					checkpoint.mode,
					checkpoint.step,
					checkpoint.masked ? 1 : 0,
					hintLevel,
					JSON.stringify(draftChoiceIds),
					draftNote,
					updatedAt,
					revision,
					deviceId,
					baseSeq ?? null,
				);

			const saved: QdvlCheckpoint = {
				workspaceId: checkpoint.workspaceId,
				currentQuestionId: checkpoint.currentQuestionId ?? null,
				mode: checkpoint.mode,
				step: checkpoint.step,
				masked: Boolean(checkpoint.masked),
				hintLevel,
				draftChoiceIds,
				draftNote,
				updatedAt,
				revision,
				deviceId,
				...(baseSeq !== undefined ? { baseSeq } : {}),
			};

			if (!opts?.fromRemote) {
				const ws = this.getWorkspace(checkpoint.workspaceId);
				const qRow = saved.currentQuestionId
					? (this.db
						.prepare("SELECT fingerprint, original_no FROM qdvl_questions WHERE id = ?")
						.get(saved.currentQuestionId) as { fingerprint?: string; original_no?: string } | undefined)
					: undefined;
				this.enqueueOutboxEvent(
					"checkpoint",
					{
						courseId: ws?.courseId ?? null,
						workspaceId: saved.workspaceId,
						currentQuestionId: saved.currentQuestionId,
						currentQuestionFingerprint: qRow?.fingerprint ?? null,
						currentQuestionOriginalNo: qRow?.original_no ?? null,
						mode: saved.mode,
						step: saved.step,
						masked: saved.masked,
						hintLevel: saved.hintLevel,
						draftChoiceIds: saved.draftChoiceIds,
						draftNote: saved.draftNote,
						updatedAt: saved.updatedAt,
						revision: saved.revision,
						deviceId: saved.deviceId,
						...(saved.baseSeq !== undefined ? { baseSeq: saved.baseSeq } : {}),
					},
					makeId("out_cp"),
					updatedAt,
				);
			}

			return saved;
		});
	}

	getCheckpoint(workspaceId: string): QdvlCheckpoint | null {
		const row = this.db
			.prepare("SELECT * FROM qdvl_checkpoints WHERE workspace_id = ?")
			.get(workspaceId) as Record<string, unknown> | undefined;
		return row ? rowToCheckpoint(row) : null;
	}

	// ─── Export / Import Bundle ────────────────────────────────────────────────

	exportBundle(workspaceId: string, courseId: string): QdvlExportBundle {
		const questions = this.listQuestions(workspaceId);
		const fpByQuestionId = new Map<string, string>();
		const allQuestionRows = this.db
			.prepare("SELECT id, fingerprint FROM qdvl_questions WHERE workspace_id = ?")
			.all(workspaceId) as Array<{ id: string; fingerprint: string }>;
		for (const r of allQuestionRows) {
			fpByQuestionId.set(r.id, r.fingerprint);
		}

		const decisionRows = this.db
			.prepare(
				`SELECT d.* FROM qdvl_decisions d
				 JOIN qdvl_questions q ON q.id = d.question_id
				 WHERE q.workspace_id = ?
				 ORDER BY d.confirmed_at ASC, d.rowid ASC`,
			)
			.all(workspaceId) as Record<string, unknown>[];
		const decisions = decisionRows.map(rowToDecision);

		const attemptRows = this.db
			.prepare("SELECT * FROM qdvl_attempts WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(workspaceId) as Record<string, unknown>[];
		const attempts = attemptRows.map(rowToAttempt);

		const masteryRows = this.db
			.prepare(
				`SELECT m.* FROM qdvl_mastery m
				 JOIN qdvl_questions q ON q.id = m.question_id
				 WHERE q.workspace_id = ?`,
			)
			.all(workspaceId) as Record<string, unknown>[];
		const mastery = masteryRows.map(rowToMastery);

		const checkpoint = this.getCheckpoint(workspaceId);

		const pinnedRows = this.db
			.prepare("SELECT * FROM qdvl_evidence_links WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(workspaceId) as Record<string, unknown>[];
		const pinnedEvidence: QdvlExportBundle["pinnedEvidence"] = [];
		for (const r of pinnedRows) {
			const link = rowToPinnedEvidence(r);
			const fp = fpByQuestionId.get(link.questionId);
			if (!fp) continue;
			pinnedEvidence.push({
				questionFingerprint: fp,
				docSha256: link.docSha256,
				docTitle: link.docTitle,
				locatorKind: link.locatorKind,
				...(link.figureRelPath ? { figureRelPath: link.figureRelPath } : {}),
				pageNo: link.pageNo,
				caption: link.caption,
				sourceLabel: link.sourceLabel,
			});
		}

		return {
			schemaVersion: 1,
			exportedAt: nowIso(),
			courseId,
			workspaceId,
			questions,
			decisions,
			attempts,
			mastery,
			checkpoint,
			pinnedEvidence,
		};
	}

	importBundle(
		workspaceId: string,
		bundle: QdvlExportBundle,
		opts?: QdvlImportBundleOptions,
	): QdvlImportBundleResult {
		if (!bundle || bundle.schemaVersion !== 1) {
			throw new Error("Unsupported or invalid QDVL export bundle (expected schemaVersion === 1)");
		}
		const ws = this.getWorkspace(workspaceId);
		if (!ws) {
			throw new Error(`Workspace not found: ${workspaceId}`);
		}

		return this.inTransaction(() => {
			const now = nowIso();
			const existingRows = this.db
				.prepare("SELECT id, fingerprint FROM qdvl_questions WHERE workspace_id = ?")
				.all(workspaceId) as Array<{ id: string; fingerprint: string }>;
			const fpToTargetId = new Map<string, string>();
			for (const r of existingRows) {
				if (!fpToTargetId.has(r.fingerprint)) {
					fpToTargetId.set(r.fingerprint, r.id);
				}
			}

			const oldIdToTargetId = new Map<string, string>();
			let restoredQuestions = 0;

			// Ensure every question in the bundle exists in the target workspace (re-binding by fingerprint).
			const bundleQuestions = Array.isArray(bundle.questions) ? bundle.questions : [];
			const missingQuestions = bundleQuestions.filter((q) => !fpToTargetId.has(q.fingerprint));

			let bankRevId = this.getLatestBankRev(workspaceId)?.id ?? null;
			if (!bankRevId && bundleQuestions.length > 0) {
				bankRevId = makeId("rev");
				const counts: QdvlImportCounts = {
					total: bundleQuestions.length,
					gradable: bundleQuestions.filter((q) => q.status === "gradable").length,
					practiceOnly: bundleQuestions.filter((q) => q.status === "practice_only").length,
					needsReview: bundleQuestions.filter((q) => q.status === "needs_review").length,
					unparsed: bundleQuestions.filter((q) => q.status === "unparsed").length,
				};
				this.db
					.prepare(
						`INSERT INTO qdvl_bank_revs (id, workspace_id, import_hash, declared_count, counts_json, anomalies_json, created_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(bankRevId, workspaceId, `bundle_${bundle.exportedAt}`, bundleQuestions.length, JSON.stringify(counts), "[]", now);
			}

			if (missingQuestions.length > 0 && bankRevId) {
				const maxSeqRow = this.db
					.prepare("SELECT COALESCE(MAX(seq), -1) AS max_seq FROM qdvl_questions WHERE workspace_id = ? AND bank_rev_id = ?")
					.get(workspaceId, bankRevId) as { max_seq?: number } | undefined;
				let nextSeq = Number(maxSeqRow?.max_seq ?? -1) + 1;

				const insertQ = this.db.prepare(
					`INSERT INTO qdvl_questions (
						id, workspace_id, bank_rev_id, seq, section, original_no,
						line_start, line_end, raw, stem, type, fingerprint,
						status, status_reason, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				);
				const insertOpt = this.db.prepare(
					`INSERT OR REPLACE INTO qdvl_options (question_id, id, label, text, position)
					 VALUES (?, ?, ?, ?, ?)`,
				);
				const insertClaim = this.db.prepare(
					`INSERT OR REPLACE INTO qdvl_claims (question_id, id, kind, raw_key, option_ids_json, rationale, section, original_no)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				);

				for (const q of missingQuestions) {
					const newId = makeId("q");
					insertQ.run(
						newId,
						workspaceId,
						bankRevId,
						nextSeq++,
						q.section,
						q.originalNo,
						q.lineStart,
						q.lineEnd,
						q.raw,
						q.stem,
						q.type,
						q.fingerprint,
						q.status,
						q.statusReason ?? null,
						now,
						now,
					);
					for (const opt of q.options ?? []) {
						insertOpt.run(newId, opt.id, opt.label, opt.text, opt.position);
					}
					for (const claim of q.claims ?? []) {
						insertClaim.run(
							newId,
							claim.id,
							claim.kind,
							claim.rawKey,
							JSON.stringify(claim.optionIds),
							claim.rationale ?? "",
							claim.section ?? null,
							claim.originalNo ?? null,
						);
					}
					fpToTargetId.set(q.fingerprint, newId);
					restoredQuestions++;
				}
			}

			for (const q of bundleQuestions) {
				const targetId = fpToTargetId.get(q.fingerprint);
				if (targetId) {
					oldIdToTargetId.set(q.id, targetId);
				}
			}

			// Restore decisions (re-bound to target question IDs; avoid ID collisions across workspaces).
			let restoredDecisions = 0;
			const oldDecIdToNewDecId = new Map<string, string>();
			const findExistingDec = this.db.prepare(
				`SELECT id FROM qdvl_decisions
				 WHERE question_id = ? AND policy = ? AND option_ids_json = ? AND confirmed_at = ?
				 LIMIT 1`,
			);
			const checkDecIdTaken = this.db.prepare("SELECT id FROM qdvl_decisions WHERE id = ? LIMIT 1");
			const insertDec = this.db.prepare(
				`INSERT INTO qdvl_decisions (id, question_id, policy, claim_id, option_ids_json, rationale, confirmed_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			);
			const updateQStatus = this.db.prepare(
				"UPDATE qdvl_questions SET status = ?, status_reason = NULL, updated_at = ? WHERE id = ?",
			);
			for (const dec of bundle.decisions ?? []) {
				const targetQid = oldIdToTargetId.get(dec.questionId);
				if (!targetQid) continue;
				const optJson = JSON.stringify(dec.optionIds ?? []);
				const confirmedAt = dec.confirmedAt || now;
				const already = findExistingDec.get(targetQid, dec.policy, optJson, confirmedAt) as
					| { id: string }
					| undefined;
				if (already) {
					oldDecIdToNewDecId.set(dec.id, already.id);
				} else {
					const taken = checkDecIdTaken.get(dec.id);
					const newDecId = taken ? makeId("dec") : dec.id;
					insertDec.run(
						newDecId,
						targetQid,
						dec.policy,
						dec.claimId ?? null,
						optJson,
						dec.rationale ?? null,
						confirmedAt,
					);
					oldDecIdToNewDecId.set(dec.id, newDecId);
					restoredDecisions++;
				}
				const nextStatus: QdvlQuestionStatus = dec.policy === "practice_only" ? "practice_only" : "gradable";
				updateQStatus.run(nextStatus, now, targetQid);
			}

			// Restore attempts (idempotent by (workspace_id, event_id), re-bound to target question IDs).
			let restoredAttempts = 0;
			const affectedQuestionIds = new Set<string>();
			const insertAttempt = this.db.prepare(
				`INSERT OR IGNORE INTO qdvl_attempts (
					event_id, workspace_id, question_id, choice_ids_json,
					is_correct, gradable, hint_level, error_tag, confidence,
					active_ms, decision_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const att of bundle.attempts ?? []) {
				const targetQid = oldIdToTargetId.get(att.questionId);
				if (!targetQid) continue;
				const mappedDecId = att.decisionId ? (oldDecIdToNewDecId.get(att.decisionId) ?? att.decisionId) : null;
				const info = insertAttempt.run(
					att.eventId,
					workspaceId,
					targetQid,
					JSON.stringify(att.choiceIds ?? []),
					att.isCorrect === null ? null : att.isCorrect ? 1 : 0,
					att.gradable ? 1 : 0,
					att.hintLevel ?? 0,
					att.errorTag ?? null,
					att.confidence ?? null,
					att.activeMs ?? null,
					mappedDecId,
					att.createdAt || now,
				);
				if (Number(info.changes ?? 0) > 0) {
					restoredAttempts++;
					affectedQuestionIds.add(targetQid);
				}
			}

			// Recompute mastery for questions that gained attempts, and restore any
			// explicit mastery rows for questions without attempts.
			for (const targetQid of affectedQuestionIds) {
				const allAttempts = this.listAttempts(targetQid);
				const projected = projectMasteryFromAttempts(targetQid, allAttempts);
				this.upsertMasteryRow(projected);
			}
			for (const m of bundle.mastery ?? []) {
				const targetQid = oldIdToTargetId.get(m.questionId);
				if (!targetQid || affectedQuestionIds.has(targetQid)) continue;
				this.upsertMasteryRow({ ...m, questionId: targetQid });
			}

			// Restore pinned evidence (re-bound by questionFingerprint + docSha256).
			let restoredPinnedEvidence = 0;
			for (const link of bundle.pinnedEvidence ?? []) {
				const targetQid = fpToTargetId.get(link.questionFingerprint);
				if (!targetQid) continue;
				const sha = link.docSha256.trim().toLowerCase();
				const relPath = link.figureRelPath?.trim() || null;
				const pageNo = link.pageNo ?? null;
				const exists = this.db
					.prepare(
						`SELECT id FROM qdvl_evidence_links
						 WHERE workspace_id = ? AND question_id = ? AND doc_sha256 = ?
						   AND locator_kind = ? AND COALESCE(figure_rel_path, '') = ?
						   AND COALESCE(page_no, -1) = ?
						 LIMIT 1`,
					)
					.get(workspaceId, targetQid, sha, link.locatorKind, relPath ?? "", pageNo ?? -1);
				if (!exists) {
					this.db
						.prepare(
							`INSERT INTO qdvl_evidence_links (
								id, workspace_id, question_id, doc_sha256, doc_title,
								locator_kind, figure_rel_path, page_no, caption, source_label, created_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
						)
						.run(
							makeId("evl"),
							workspaceId,
							targetQid,
							sha,
							link.docTitle,
							link.locatorKind,
							relPath,
							pageNo,
							link.caption,
							link.sourceLabel,
							now,
						);
					restoredPinnedEvidence++;
				}
			}

			// Restore checkpoint (re-binding currentQuestionId) with anti-regression guard.
			let restoredCheckpoint = false;
			let checkpointKeptLocal = false;
			let checkpointConflict: QdvlCheckpointConflict | undefined;

			if (bundle.checkpoint) {
				const mappedQid = bundle.checkpoint.currentQuestionId
					? (oldIdToTargetId.get(bundle.checkpoint.currentQuestionId) ?? null)
					: null;
				const localCp = this.getCheckpoint(workspaceId);
				const incomingRev =
					typeof bundle.checkpoint.revision === "number" && Number.isFinite(bundle.checkpoint.revision)
						? Math.max(1, Math.round(bundle.checkpoint.revision))
						: 1;
				const incomingUpdatedAt = bundle.checkpoint.updatedAt || now;

				if (localCp && !opts?.overwriteCheckpoint) {
					const localRev = localCp.revision ?? 1;
					const tsCmp = compareIsoTimestamps(localCp.updatedAt, incomingUpdatedAt);
					const localNewerOrEqualTs = tsCmp >= 0;
					const localNewerOrEqualRev = localRev >= incomingRev;

					if (localNewerOrEqualTs || localNewerOrEqualRev) {
						checkpointKeptLocal = true;
						checkpointConflict = {
							reason: localNewerOrEqualTs ? "local_newer_timestamp" : "local_newer_revision",
							localUpdatedAt: localCp.updatedAt,
							incomingUpdatedAt,
							localRevision: localRev,
							incomingRevision: incomingRev,
							localQuestionId: localCp.currentQuestionId,
							incomingQuestionId: mappedQid,
						};
					} else {
						this.saveCheckpoint(
							{
								...bundle.checkpoint,
								workspaceId,
								currentQuestionId: mappedQid,
								revision: incomingRev,
								updatedAt: incomingUpdatedAt,
							},
							{ fromRemote: true },
						);
						restoredCheckpoint = true;
					}
				} else {
					this.saveCheckpoint(
						{
							...bundle.checkpoint,
							workspaceId,
							currentQuestionId: mappedQid,
							revision: incomingRev,
							updatedAt: incomingUpdatedAt,
						},
						{ fromRemote: true },
					);
					restoredCheckpoint = true;
				}
			}

			return {
				restoredQuestions,
				restoredDecisions,
				restoredAttempts,
				restoredPinnedEvidence,
				restoredCheckpoint,
				checkpointKeptLocal,
				...(checkpointConflict ? { checkpointConflict } : {}),
			};
		});
	}

	// ─── Remote Handoff Event Application (Sync 2.0 Phase 2) ───────────────────

	applyRemoteHandoffEvent(event: {
		eventId: string;
		kind: string;
		payload: Record<string, unknown>;
		deviceId: string;
		deviceLabel?: string;
	}): QdvlApplyRemoteEventResult {
		const eventId = event.eventId?.trim();
		if (!eventId) {
			return { applied: false };
		}

		return this.inTransaction(() => {
			const alreadyApplied = this.db
				.prepare("SELECT event_id FROM qdvl_applied_events WHERE event_id = ?")
				.get(eventId);
			if (alreadyApplied) {
				return { applied: false };
			}

			const payload = event.payload ?? {};
			const markApplied = () => {
				this.db
					.prepare("INSERT OR IGNORE INTO qdvl_applied_events (event_id, applied_at) VALUES (?, ?)")
					.run(eventId, nowIso());
			};

			const resolveWorkspace = (): QdvlWorkspace | null => {
				const courseId = typeof payload.courseId === "string" ? payload.courseId.trim() : "";
				if (courseId) {
					return this.getOrCreateWorkspace(courseId);
				}
				const workspaceId = typeof payload.workspaceId === "string" ? payload.workspaceId.trim() : "";
				if (workspaceId) {
					return this.getWorkspace(workspaceId);
				}
				return null;
			};

			const resolveQuestionId = (workspaceId: string, fpKey = "questionFingerprint", idKey = "questionId"): string | null => {
				const fp = typeof payload[fpKey] === "string" ? String(payload[fpKey]).trim() : "";
				if (fp) {
					const row = this.db
						.prepare("SELECT id FROM qdvl_questions WHERE workspace_id = ? AND fingerprint = ? LIMIT 1")
						.get(workspaceId, fp) as { id?: string } | undefined;
					if (row?.id) return row.id;
				}
				const qid = typeof payload[idKey] === "string" ? String(payload[idKey]).trim() : "";
				if (qid) {
					const row = this.db
						.prepare("SELECT id FROM qdvl_questions WHERE id = ? AND workspace_id = ? LIMIT 1")
						.get(qid, workspaceId) as { id?: string } | undefined;
					if (row?.id) return row.id;
				}
				return null;
			};

			if (event.kind === "attempt") {
				const ws = resolveWorkspace();
				if (!ws) return { applied: false };
				const targetQid = resolveQuestionId(ws.id);
				if (!targetQid) return { applied: false };

				const attemptEventId =
					typeof payload.eventId === "string" && payload.eventId.trim()
						? payload.eventId.trim()
						: eventId;
				const choiceIds = Array.isArray(payload.choiceIds) ? payload.choiceIds.map(String) : [];
				const hintLevel = typeof payload.hintLevel === "number" ? payload.hintLevel : 0;
				const errorTag = typeof payload.errorTag === "string" ? (payload.errorTag as QdvlErrorTag) : undefined;
				const confidence =
					payload.confidence === "sure" || payload.confidence === "unsure" || payload.confidence === "guess"
						? payload.confidence
						: undefined;
				const activeMs = typeof payload.activeMs === "number" ? payload.activeMs : undefined;
				const createdAt = typeof payload.createdAt === "string" ? payload.createdAt : undefined;

				const res = this.submitAttempt(
					{
						eventId: attemptEventId,
						workspaceId: ws.id,
						questionId: targetQid,
						choiceIds,
						hintLevel,
						...(errorTag ? { errorTag } : {}),
						...(confidence ? { confidence } : {}),
						...(activeMs !== undefined ? { activeMs } : {}),
						...(createdAt ? { createdAt } : {}),
					},
					{ fromRemote: true },
				);
				markApplied();
				return { applied: !res.deduplicated };
			}

			if (event.kind === "decision") {
				const ws = resolveWorkspace();
				if (!ws) return { applied: false };
				const targetQid = resolveQuestionId(ws.id);
				if (!targetQid) return { applied: false };

				const policy = String(payload.policy ?? "") as QdvlDecision["policy"];
				if (!["school_key", "personal_review", "custom", "practice_only"].includes(policy)) {
					return { applied: false };
				}
				const optionIds = Array.isArray(payload.optionIds) ? payload.optionIds.map(String) : undefined;
				const claimId = typeof payload.claimId === "string" ? payload.claimId : null;
				const rationale = typeof payload.rationale === "string" ? payload.rationale : undefined;

				this.upsertDecision(
					targetQid,
					{
						policy,
						claimId,
						...(optionIds ? { optionIds } : {}),
						...(rationale !== undefined ? { rationale } : {}),
					},
					{ fromRemote: true },
				);
				markApplied();
				return { applied: true };
			}

			if (event.kind === "evidence_pin") {
				const ws = resolveWorkspace();
				if (!ws) return { applied: false };
				const targetQid = resolveQuestionId(ws.id);
				if (!targetQid) return { applied: false };

				const docSha256 = typeof payload.docSha256 === "string" ? payload.docSha256.trim() : "";
				if (!docSha256) return { applied: false };
				const locatorKind = payload.locatorKind === "page" ? "page" : "figure";
				const figureRelPath = typeof payload.figureRelPath === "string" ? payload.figureRelPath : undefined;
				const pageNo = typeof payload.pageNo === "number" ? payload.pageNo : null;
				const docTitle = typeof payload.docTitle === "string" ? payload.docTitle : "未命名文档";
				const caption = typeof payload.caption === "string" ? payload.caption : "";
				const sourceLabel = (typeof payload.sourceLabel === "string" ? payload.sourceLabel : "教材原图") as QdvlSourceLabel;

				this.pinEvidenceLink(
					ws.id,
					targetQid,
					{
						docSha256,
						docTitle,
						locatorKind,
						...(figureRelPath ? { figureRelPath } : {}),
						pageNo,
						caption,
						sourceLabel,
					},
					{ fromRemote: true },
				);
				markApplied();
				return { applied: true };
			}

			if (event.kind === "checkpoint") {
				const ws = resolveWorkspace();
				if (!ws) return { applied: false };

				const targetQid = resolveQuestionId(ws.id, "currentQuestionFingerprint", "currentQuestionId");
				const incomingUpdatedAt =
					typeof payload.updatedAt === "string" && payload.updatedAt.trim()
						? payload.updatedAt.trim()
						: nowIso();
				const incomingRev =
					typeof payload.revision === "number" && Number.isFinite(payload.revision)
						? Math.max(1, Math.round(payload.revision))
						: 1;
				const localCp = this.getCheckpoint(ws.id);

				if (localCp) {
					const localRev = localCp.revision ?? 1;
					const tsCmp = compareIsoTimestamps(localCp.updatedAt, incomingUpdatedAt);
					const localHasDraft = localCp.draftNote.trim().length > 0 || localCp.draftChoiceIds.length > 0;
					const differentDevice = Boolean(localCp.deviceId && event.deviceId && localCp.deviceId !== event.deviceId);
					if (
						localRev > incomingRev
						|| tsCmp >= 0
						|| (localRev >= incomingRev && localHasDraft && differentDevice)
					) {
						markApplied();
						return { applied: false, conflict: true };
					}
				}

				const mode: QdvlCheckpoint["mode"] =
					payload.mode === "question_first" ? "question_first" : "visual_first";
				const step: QdvlCheckpoint["step"] =
					["explore", "recall", "answer", "feedback"].includes(String(payload.step))
						? (String(payload.step) as QdvlCheckpoint["step"])
						: "explore";

				this.saveCheckpoint(
					{
						workspaceId: ws.id,
						currentQuestionId: targetQid,
						mode,
						step,
						masked: Boolean(payload.masked),
						hintLevel: typeof payload.hintLevel === "number" ? payload.hintLevel : 0,
						draftChoiceIds: Array.isArray(payload.draftChoiceIds) ? payload.draftChoiceIds.map(String) : [],
						draftNote: typeof payload.draftNote === "string" ? payload.draftNote : "",
						updatedAt: incomingUpdatedAt,
						revision: incomingRev,
						deviceId: event.deviceId,
						...(typeof payload.baseSeq === "number" ? { baseSeq: payload.baseSeq } : {}),
					},
					{ fromRemote: true },
				);
				markApplied();
				return { applied: true };
			}

			if (event.kind === "reading_pos") {
				const docSha256 = typeof payload.docSha256 === "string" ? payload.docSha256.trim().toLowerCase() : "";
				if (!docSha256) return { applied: false };
				const incomingUpdatedAt =
					typeof payload.updatedAt === "string" && payload.updatedAt.trim()
						? payload.updatedAt.trim()
						: nowIso();

				const existingRow = this.db
					.prepare("SELECT updated_at FROM qdvl_reading_positions WHERE doc_sha256 = ?")
					.get(docSha256) as { updated_at?: string } | undefined;
				if (existingRow?.updated_at && compareIsoTimestamps(existingRow.updated_at, incomingUpdatedAt) >= 0) {
					markApplied();
					return { applied: false, conflict: true };
				}

				const pageNo = Math.max(1, Math.round(Number(payload.pageNo ?? 1) || 1));
				const docTitle = typeof payload.docTitle === "string" ? payload.docTitle : "未命名文档";
				const courseId = typeof payload.courseId === "string" ? payload.courseId : null;
				const docId = typeof payload.docId === "string" ? payload.docId : undefined;
				const chapterIndex = typeof payload.chapterIndex === "number" ? payload.chapterIndex : undefined;
				const scrollRatio = typeof payload.scrollRatio === "number" ? payload.scrollRatio : undefined;
				const anchorText = typeof payload.anchorText === "string" ? payload.anchorText : undefined;
				const deviceLabel =
					event.deviceLabel
					?? (typeof payload.deviceLabel === "string" ? payload.deviceLabel : undefined);

				this.saveReadingPosition(
					{
						docSha256,
						...(docId ? { docId } : {}),
						docTitle,
						courseId,
						pageNo,
						...(chapterIndex !== undefined ? { chapterIndex } : {}),
						...(scrollRatio !== undefined ? { scrollRatio } : {}),
						...(anchorText !== undefined ? { anchorText } : {}),
						updatedAt: incomingUpdatedAt,
						deviceId: event.deviceId,
						...(deviceLabel ? { deviceLabel } : {}),
					},
					{ fromRemote: true },
				);
				markApplied();
				return { applied: true };
			}

			if (event.kind === "bank_ref") {
				markApplied();
				return { applied: true };
			}

			return { applied: false };
		});
	}
}
