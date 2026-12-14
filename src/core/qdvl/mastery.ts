import type {
	QdvlAttempt,
	QdvlDecision,
	QdvlErrorTag,
	QdvlMasteryRecord,
	QdvlQuestionRecord,
} from "./types.ts";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function addDaysIso(baseIso: string, days: number): string {
	const baseMs = Date.parse(baseIso);
	const safeMs = Number.isFinite(baseMs) ? baseMs : Date.now();
	return new Date(safeMs + days * MS_PER_DAY).toISOString();
}

function round3(value: number): number {
	return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}

function clampLevel(n: number): 0 | 1 | 2 | 3 | 4 | 5 {
	if (n <= 0) return 0;
	if (n === 1) return 1;
	if (n === 2) return 2;
	if (n === 3) return 3;
	if (n === 4) return 4;
	return 5;
}

/**
 * Pure attempt grading.
 * Blocks grading whenever the question is not `gradable` (e.g. `needs_review`,
 * `practice_only`, `unparsed`) or lacks a valid confirmed decision.
 */
export function gradeQdvlAttempt(
	question: Pick<QdvlQuestionRecord, "status" | "options">,
	decision: QdvlDecision | null | undefined,
	choiceIds: string[],
): { gradable: boolean; isCorrect: boolean | null; correctOptionIds: string[] } {
	if (!decision || decision.policy === "practice_only") {
		return { gradable: false, isCorrect: null, correctOptionIds: [] };
	}
	if (question.status !== "gradable") {
		return { gradable: false, isCorrect: null, correctOptionIds: [] };
	}

	const validOptionIds = new Set(question.options.map((o) => o.id));
	const correctOptionIds = [...new Set(decision.optionIds)].filter((id) =>
		validOptionIds.has(id),
	);
	if (
		correctOptionIds.length === 0 ||
		correctOptionIds.length !== new Set(decision.optionIds).size
	) {
		return { gradable: false, isCorrect: null, correctOptionIds: [] };
	}

	const normalizedChoices = [...new Set(choiceIds)].sort();
	const normalizedCorrect = [...correctOptionIds].sort();
	const isCorrect =
		normalizedChoices.length === normalizedCorrect.length &&
		normalizedChoices.every((id, idx) => id === normalizedCorrect[idx]);

	return {
		gradable: true,
		isCorrect,
		correctOptionIds: normalizedCorrect,
	};
}

/**
 * Projects a mastery record from the full attempt history of a question.
 * - Wrong -> next day due (+1d), streak reset, level - 1
 * - Right -> +1d (streak 1) / +3d (streak 2) / +7d (streak >= 3), level + 1
 * - `question_issue` -> NEVER downgrades mastery, streak, or wrongCount
 */
export function projectMasteryFromAttempts(
	questionId: string,
	attempts: readonly QdvlAttempt[],
	nowIso?: string,
): QdvlMasteryRecord {
	const fallbackNow = nowIso ?? new Date().toISOString();
	const relevant = attempts
		.filter((a) => a.questionId === questionId)
		.sort((a, b) => {
			const ta = Date.parse(a.createdAt);
			const tb = Date.parse(b.createdAt);
			if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
				return ta - tb;
			}
			return a.eventId.localeCompare(b.eventId);
		});

	let recognitionScore = 0;
	let recallScore = 0;
	let explanationScore = 0;
	let level: 0 | 1 | 2 | 3 | 4 | 5 = 0;
	let correctStreak = 0;
	let wrongCount = 0;
	let lastErrorTag: QdvlErrorTag | undefined;
	let dueAt: string | null = null;
	let updatedAt = fallbackNow;

	for (const attempt of relevant) {
		if (attempt.createdAt) {
			updatedAt = attempt.createdAt;
		}

		// `question_issue` NEVER downgrades mastery or increments wrongCount
		if (attempt.errorTag === "question_issue") {
			lastErrorTag = "question_issue";
			continue;
		}

		if (!attempt.gradable || attempt.isCorrect === null) {
			recognitionScore = Math.max(recognitionScore, 0.15);
			continue;
		}

		const attemptTime = attempt.createdAt || fallbackNow;

		if (attempt.isCorrect) {
			correctStreak += 1;
			level = clampLevel(level + 1);
			const hintFactor =
				attempt.hintLevel <= 0 ? 1 : attempt.hintLevel === 1 ? 0.8 : 0.6;
			recognitionScore = Math.min(1, recognitionScore + 0.35 * hintFactor);
			recallScore = Math.min(
				1,
				recallScore + (attempt.hintLevel <= 0 ? 0.35 : 0.2),
			);
			explanationScore = Math.min(
				1,
				explanationScore + (attempt.confidence === "sure" ? 0.3 : 0.15),
			);

			const intervalDays =
				correctStreak === 1 ? 1 : correctStreak === 2 ? 3 : 7;
			dueAt = addDaysIso(attemptTime, intervalDays);
		} else {
			wrongCount += 1;
			correctStreak = 0;
			level = clampLevel(level - 1);
			recognitionScore = Math.max(0, recognitionScore - 0.15);
			recallScore = Math.max(0, recallScore - 0.2);
			explanationScore = Math.max(0, explanationScore - 0.1);
			lastErrorTag = attempt.errorTag ?? "unknown";
			dueAt = addDaysIso(attemptTime, 1);
		}
	}

	return {
		questionId,
		recognitionScore: round3(recognitionScore),
		recallScore: round3(recallScore),
		explanationScore: round3(explanationScore),
		level,
		correctStreak,
		wrongCount,
		...(lastErrorTag !== undefined ? { lastErrorTag } : {}),
		dueAt,
		updatedAt,
	};
}

function getQueueBucket(q: QdvlQuestionRecord, nowMs: number): number {
	const m = q.mastery;
	// 0: due
	if (m?.dueAt) {
		const dueMs = Date.parse(m.dueAt);
		if (Number.isFinite(dueMs) && dueMs <= nowMs) {
			return 0;
		}
	}
	// 1: repeatedly wrong
	if (m && m.wrongCount >= 2) {
		return 1;
	}
	// 2: unstudied
	if (
		!m ||
		(m.correctStreak === 0 &&
			m.wrongCount === 0 &&
			m.dueAt === null &&
			m.level === 0)
	) {
		return 2;
	}
	// 3: rest
	return 3;
}

/**
 * Ranks study queue in priority order:
 * 1. due (earliest dueAt first, then higher wrongCount)
 * 2. repeatedly wrong (higher wrongCount first, then lower level)
 * 3. unstudied (original order preserved)
 * 4. rest (lower level first, then earliest dueAt)
 */
export function rankStudyQueue(
	questions: readonly QdvlQuestionRecord[],
	nowIso?: string,
): QdvlQuestionRecord[] {
	const parsedNow = nowIso ? Date.parse(nowIso) : Date.now();
	const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();

	return questions
		.map((q, index) => ({ q, index, bucket: getQueueBucket(q, nowMs) }))
		.sort((a, b) => {
			if (a.bucket !== b.bucket) return a.bucket - b.bucket;

			const ma = a.q.mastery;
			const mb = b.q.mastery;

			if (a.bucket === 0) {
				const da = ma?.dueAt ? Date.parse(ma.dueAt) : Number.MAX_SAFE_INTEGER;
				const db = mb?.dueAt ? Date.parse(mb.dueAt) : Number.MAX_SAFE_INTEGER;
				if (da !== db) return da - db;
				const wa = ma?.wrongCount ?? 0;
				const wb = mb?.wrongCount ?? 0;
				if (wa !== wb) return wb - wa;
			} else if (a.bucket === 1) {
				const wa = ma?.wrongCount ?? 0;
				const wb = mb?.wrongCount ?? 0;
				if (wa !== wb) return wb - wa;
				const la = ma?.level ?? 0;
				const lb = mb?.level ?? 0;
				if (la !== lb) return la - lb;
			} else if (a.bucket === 3) {
				const la = ma?.level ?? 0;
				const lb = mb?.level ?? 0;
				if (la !== lb) return la - lb;
				const da = ma?.dueAt ? Date.parse(ma.dueAt) : Number.MAX_SAFE_INTEGER;
				const db = mb?.dueAt ? Date.parse(mb.dueAt) : Number.MAX_SAFE_INTEGER;
				if (da !== db) return da - db;
			}

			return a.index - b.index;
		})
		.map((item) => item.q);
}
