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
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { LIBRARY_DIR } from "../../config.ts";
import {
	gradeQdvlAttempt,
	projectMasteryFromAttempts,
	type QdvlAttempt,
	type QdvlCheckpoint,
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
	type QdvlQuestionRecord,
	type QdvlQuestionStatus,
	type QdvlQuestionType,
	type QdvlSourceLabel,
} from "../core/qdvl/index.ts";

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

export interface QdvlImportBundleResult {
	restoredQuestions: number;
	restoredDecisions: number;
	restoredAttempts: number;
	restoredPinnedEvidence: number;
	restoredCheckpoint: boolean;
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
	updated_at TEXT NOT NULL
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
	};
}

export class QdvlStore {
	readonly rootDir: string;
	readonly dbPath: string;
	private readonly db: DatabaseSync;

	constructor(rootDir = LIBRARY_DIR) {
		this.rootDir = path.resolve(rootDir);
		fs.mkdirSync(this.rootDir, { recursive: true });
		this.dbPath = path.join(this.rootDir, "qdvl.sqlite");
		this.db = new DatabaseSync(this.dbPath);
		this.db.exec(
			"PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
		);
		this.db.exec(SCHEMA_SQL);
	}

	close(): void {
		this.db.close();
	}

	private inTransaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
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
		}
	}

	// ─── Workspaces ────────────────────────────────────────────────────────────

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
			const existing = this.db
				.prepare(
					"SELECT * FROM qdvl_workspaces WHERE course_id = ? AND COALESCE(exam_id, '') = ?",
				)
				.get(normalizedCourseId, normalizedExamId ?? "") as Record<string, unknown> | undefined;
			if (existing) {
				return rowToWorkspace(existing);
			}
			const id = makeId("qws");
			const now = nowIso();
			this.db
				.prepare(
					`INSERT INTO qdvl_workspaces (id, course_id, exam_id, title, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)`,
				)
				.run(id, normalizedCourseId, normalizedExamId, (title ?? "").trim(), now, now);
			return {
				id,
				courseId: normalizedCourseId,
				examId: normalizedExamId,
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

	upsertDecision(questionId: string, input: QdvlUpsertDecisionInput): QdvlUpsertDecisionResult {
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

	submitAttempt(input: QdvlSubmitAttemptInput): QdvlSubmitAttemptResult {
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
				return rowToPinnedEvidence(updated);
			}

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

			return {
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

	saveCheckpoint(checkpoint: Omit<QdvlCheckpoint, "updatedAt"> & { updatedAt?: string }): QdvlCheckpoint {
		const updatedAt = checkpoint.updatedAt ?? nowIso();
		this.db
			.prepare(
				`INSERT INTO qdvl_checkpoints (
					workspace_id, current_question_id, mode, step, masked,
					hint_level, draft_choice_ids_json, draft_note, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(workspace_id) DO UPDATE SET
					current_question_id = excluded.current_question_id,
					mode = excluded.mode,
					step = excluded.step,
					masked = excluded.masked,
					hint_level = excluded.hint_level,
					draft_choice_ids_json = excluded.draft_choice_ids_json,
					draft_note = excluded.draft_note,
					updated_at = excluded.updated_at`,
			)
			.run(
				checkpoint.workspaceId,
				checkpoint.currentQuestionId ?? null,
				checkpoint.mode,
				checkpoint.step,
				checkpoint.masked ? 1 : 0,
				Math.max(0, Math.round(checkpoint.hintLevel)),
				JSON.stringify(checkpoint.draftChoiceIds ?? []),
				checkpoint.draftNote ?? "",
				updatedAt,
			);

		return {
			workspaceId: checkpoint.workspaceId,
			currentQuestionId: checkpoint.currentQuestionId ?? null,
			mode: checkpoint.mode,
			step: checkpoint.step,
			masked: Boolean(checkpoint.masked),
			hintLevel: Math.max(0, Math.round(checkpoint.hintLevel)),
			draftChoiceIds: checkpoint.draftChoiceIds ?? [],
			draftNote: checkpoint.draftNote ?? "",
			updatedAt,
		};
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

	importBundle(workspaceId: string, bundle: QdvlExportBundle): QdvlImportBundleResult {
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

			// Restore checkpoint (re-binding currentQuestionId).
			let restoredCheckpoint = false;
			if (bundle.checkpoint) {
				const mappedQid = bundle.checkpoint.currentQuestionId
					? (oldIdToTargetId.get(bundle.checkpoint.currentQuestionId) ?? null)
					: null;
				this.saveCheckpoint({
					...bundle.checkpoint,
					workspaceId,
					currentQuestionId: mappedQid,
				});
				restoredCheckpoint = true;
			}

			return {
				restoredQuestions,
				restoredDecisions,
				restoredAttempts,
				restoredPinnedEvidence,
				restoredCheckpoint,
			};
		});
	}
}
