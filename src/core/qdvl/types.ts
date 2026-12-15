export type QdvlQuestionType = "mcq" | "true_false" | "unknown";

export type QdvlQuestionStatus =
	| "gradable"
	| "practice_only"
	| "needs_review"
	| "unparsed";

export type QdvlErrorTag =
	| "vocab"
	| "concept"
	| "similar_structure"
	| "negation"
	| "question_issue"
	| "unknown";

export type QdvlClaimKind = "school_key" | "personal_review" | "inline_key";

export type QdvlSourceLabel = "教材原图" | "教材原页" | "课件" | "用户补充" | "暂缺";

export interface QdvlOption {
	id: string;
	label: string;
	text: string;
	position: number;
}

export interface QdvlClaim {
	id: string;
	kind: QdvlClaimKind;
	rawKey: string;
	optionIds: string[];
	rationale: string;
	section?: string;
	originalNo?: string;
}

export interface QdvlParsedQuestion {
	fingerprint: string;
	section: string;
	originalNo: string;
	lineStart: number;
	lineEnd: number;
	raw: string;
	stem: string;
	type: QdvlQuestionType;
	options: QdvlOption[];
	claims: QdvlClaim[];
	status: QdvlQuestionStatus;
	statusReason?: string;
}

export type QdvlImportAnomalyKind =
	| "missing_number"
	| "duplicate_number"
	| "few_options"
	| "out_of_range_key"
	| "multiple_answers"
	| "conflict_key"
	| "missing_key"
	| "unparsed_block"
	| "count_mismatch";

export interface QdvlImportAnomaly {
	kind: QdvlImportAnomalyKind;
	originalNo?: string;
	section?: string;
	lineStart?: number;
	message: string;
}

export interface QdvlImportCounts {
	total: number;
	gradable: number;
	practiceOnly: number;
	needsReview: number;
	unparsed: number;
}

export interface QdvlImportPreview {
	importHash: string;
	questions: QdvlParsedQuestion[];
	counts: QdvlImportCounts;
	anomalies: QdvlImportAnomaly[];
	declaredCount?: number;
}

export interface QdvlDecision {
	id: string;
	questionId: string;
	policy: "school_key" | "personal_review" | "custom" | "practice_only";
	claimId?: string | null;
	optionIds: string[];
	rationale?: string;
	confirmedAt: string;
}

export interface QdvlMasteryRecord {
	questionId: string;
	recognitionScore: number;
	recallScore: number;
	explanationScore: number;
	level: 0 | 1 | 2 | 3 | 4 | 5;
	correctStreak: number;
	wrongCount: number;
	lastErrorTag?: QdvlErrorTag;
	dueAt: string | null;
	updatedAt: string;
}

export interface QdvlQuestionRecord {
	id: string;
	workspaceId: string;
	bankRevId: string;
	section: string;
	originalNo: string;
	lineStart: number;
	lineEnd: number;
	raw: string;
	stem: string;
	type: QdvlQuestionType;
	fingerprint: string;
	status: QdvlQuestionStatus;
	statusReason?: string;
	options: QdvlOption[];
	claims: QdvlClaim[];
	decision?: QdvlDecision | null;
	mastery?: QdvlMasteryRecord | null;
}

export interface QdvlEvidenceCandidate {
	id: string;
	docId: string;
	docTitle: string;
	docSha256: string;
	locatorKind: "figure" | "page";
	figureId?: string;
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	nearbyText: string;
	heading: string;
	sourceLabel: QdvlSourceLabel;
	score: number;
	confidence: "high" | "medium" | "low";
	reasons: string[];
	imageUrl: string;
	pinned?: boolean;
}

export interface QdvlAttempt {
	eventId: string;
	workspaceId: string;
	questionId: string;
	choiceIds: string[];
	isCorrect: boolean | null;
	gradable: boolean;
	hintLevel: number;
	errorTag?: QdvlErrorTag;
	confidence?: "sure" | "unsure" | "guess";
	activeMs?: number;
	decisionId?: string | null;
	createdAt: string;
}

export interface QdvlCheckpoint {
	workspaceId: string;
	currentQuestionId: string | null;
	mode: "visual_first" | "question_first";
	step: "explore" | "recall" | "answer" | "feedback";
	masked: boolean;
	hintLevel: number;
	draftChoiceIds: string[];
	draftNote: string;
	updatedAt: string;
	revision?: number;
	deviceId?: string;
	baseSeq?: number;
}

export interface QdvlCheckpointConflict {
	reason: "local_newer_timestamp" | "local_newer_revision";
	localUpdatedAt: string;
	incomingUpdatedAt: string;
	localRevision: number;
	incomingRevision: number;
	localQuestionId: string | null;
	incomingQuestionId: string | null;
}

export interface QdvlReadingPosition {
	docSha256: string;
	docId?: string;
	docTitle: string;
	courseId?: string | null;
	pageNo: number;
	chapterIndex?: number;
	scrollRatio?: number;
	anchorText?: string;
	updatedAt: string;
	deviceId?: string;
	deviceLabel?: string;
}

export type QdvlOutboxEventKind =
	| "attempt"
	| "decision"
	| "evidence_pin"
	| "checkpoint"
	| "reading_pos"
	| "bank_ref";

export interface QdvlOutboxEvent {
	seq: number;
	eventId: string;
	kind: QdvlOutboxEventKind;
	payload: Record<string, unknown>;
	createdAt: string;
	ackedAt: string | null;
}

export interface QdvlHandoffSuggestion {
	id: string;
	kind: "qdvl" | "reading";
	deviceId: string;
	deviceLabel: string;
	courseId: string;
	title: string;
	detail: string;
	url: string;
	updatedAt: string;
	conflict?: boolean;
	missingDoc?: boolean;
	remoteDocId?: string;
	peerKeyId?: string;
	missingBytes?: number;
	targetPageNo?: number;
	docSha256?: string;
}

export interface QdvlPinnedEvidenceExport {
	questionFingerprint: string;
	docSha256: string;
	docTitle: string;
	locatorKind: "figure" | "page";
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	sourceLabel: QdvlSourceLabel;
}

export interface QdvlExportBundle {
	schemaVersion: 1;
	exportedAt: string;
	courseId: string;
	workspaceId: string;
	questions: QdvlQuestionRecord[];
	decisions: QdvlDecision[];
	attempts: QdvlAttempt[];
	mastery: QdvlMasteryRecord[];
	checkpoint: QdvlCheckpoint | null;
	pinnedEvidence: QdvlPinnedEvidenceExport[];
}
