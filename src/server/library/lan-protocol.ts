import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import {
	deleteExam,
	readExams,
	readExamTombstones,
	upsertSyncedExam,
	writeExamTombstones,
} from "../../store/exams.ts";
import type { QdvlReadingPositionV2, QdvlStore } from "../../store/qdvl.ts";

export interface LanCourseSummary {
	courseSyncId: string;
	courseName: string | null;
	docCount: number;
	totalBytes: number;
	updatedAt: string;
}

export interface LanReadingPositionPacket {
	docId: string;
	courseSyncId?: string | null;
	docSha256?: string | null;
	pageNo?: number | null;
	anchorText?: string | null;
	scrollRatio?: number | null;
	revision: number;
	originKeyId: string;
	updatedAt: string;
}

export interface LanCourseRenamePacket {
	courseSyncId: string;
	courseName: string;
	updatedAt: string;
}

export interface LanDocRenamePacket {
	docId: string;
	docSha256?: string | null;
	courseSyncId?: string | null;
	title: string;
	updatedAt: string;
}

export interface LanExamPacket {
	id: string;
	title: string;
	date: string;
	time?: string;
	courseId?: string | null;
	courseName?: string;
	location?: string;
	notes?: string;
	reminderDays?: number;
	updatedAt: string;
}

export interface LanQdvlEventPacket {
	eventId: string;
	kind: string;
	payload: Record<string, unknown>;
	deviceId: string;
	deviceLabel?: string;
	createdAt?: string;
}

export interface LanRemoteBookSummary {
	docId: string;
	docSha256: string;
	title: string;
	courseSyncId: string | null;
	totalBytes: number;
	parsedReady: boolean;
	figureCount: number;
}

export interface LanMissingBookSummary {
	docId: string;
	docSha256: string;
	title: string;
	courseSyncId: string | null;
	totalBytes: number;
	missingBytes: number;
	estimatedMissingBytes: number;
	peerKeyId?: string;
	parsedReady: boolean;
	figureCount: number;
}

export interface LanControlExchangePayload {
	peerKeyId: string;
	deviceName?: string;
	sentAt: string;
	courses: LanCourseSummary[];
	readingPositions: LanReadingPositionPacket[];
	courseRenames?: LanCourseRenamePacket[];
	docRenames?: LanDocRenamePacket[];
	exams?: LanExamPacket[];
	examTombstones?: Record<string, string>;
	qdvlEvents?: LanQdvlEventPacket[];
	books?: LanRemoteBookSummary[];
}

export interface LanControlExchangeResult {
	peerKeyId: string;
	acceptedCourses: LanCourseSummary[];
	appliedPositions: number;
	skippedPositions: number;
	appliedCourseRenames: number;
	appliedDocRenames: number;
	appliedExams: number;
	appliedExamTombstones: number;
	appliedQdvlEvents: number;
	remoteBooks: LanRemoteBookSummary[];
	missingBooks: LanMissingBookSummary[];
	estimatedMissingBytes: number;
	ackSeq: string;
}

export interface ApplyLanExchangeOptions {
	dataDir?: string;
	localBooks?: LanRemoteBookSummary[];
	onCourseRename?: (rename: LanCourseRenamePacket) => boolean | void;
	onDocRename?: (rename: LanDocRenamePacket) => boolean | void;
}

export function verifyLanInternalToken(req: NextRequest | Request): { ok: true } | { ok: false; status: number; error: string } {
	const expected = process.env.LH_LAN_INTERNAL_TOKEN?.trim();
	if (!expected) {
		return { ok: false, status: 503, error: "LH_LAN_INTERNAL_TOKEN is not configured" };
	}
	const authHeader = req.headers.get("authorization") ?? "";
	const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
	if (!match) {
		return { ok: false, status: 401, error: "Missing Bearer token" };
	}
	const provided = (match[1] ?? "").trim();
	const expectedBuf = Buffer.from(expected, "utf8");
	const providedBuf = Buffer.from(provided, "utf8");
	if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
		return { ok: false, status: 403, error: "Invalid internal Bearer token" };
	}
	return { ok: true };
}

export function buildAuthorizedCourseSummaries(
	store: QdvlStore,
	peerKeyId: string,
	allCourses: LanCourseSummary[],
): LanCourseSummary[] {
	return allCourses.filter((c) => store.isLanCourseAllowed(peerKeyId, c.courseSyncId));
}

export function buildReadingPositionPackets(
	store: QdvlStore,
	sinceUpdatedAt?: string | null,
): LanReadingPositionPacket[] {
	const positions = store.listReadingPositions();
	const filtered = sinceUpdatedAt
		? positions.filter((p) => p.updatedAt > sinceUpdatedAt)
		: positions;
	return filtered.map((p) => ({
		docId: p.docId ?? "",
		courseSyncId: p.courseSyncId ?? null,
		docSha256: p.docSha256 ?? null,
		pageNo: p.pageNo ?? null,
		anchorText: p.anchorText ?? null,
		scrollRatio: p.scrollRatio ?? null,
		revision: typeof p.revision === "number" ? p.revision : 1,
		originKeyId: p.originKeyId ?? "local",
		updatedAt: p.updatedAt,
	}));
}

export function computeMissingRemoteBooks(
	remoteBooks: LanRemoteBookSummary[],
	localBooks: LanRemoteBookSummary[],
	peerKeyId?: string,
	opts?: { localExcludedShas?: Set<string>; deletedTombstones?: Set<string> },
): { missingBooks: LanMissingBookSummary[]; estimatedMissingBytes: number } {
	const localBySha = new Map<string, LanRemoteBookSummary>();
	const localById = new Map<string, LanRemoteBookSummary>();
	for (const b of localBooks) {
		if (b.docSha256) localBySha.set(b.docSha256, b);
		if (b.docId) localById.set(b.docId, b);
	}
	const missingBooks: LanMissingBookSummary[] = [];
	let estimatedMissingBytes = 0;

	for (const remote of remoteBooks) {
		if (remote.docSha256 && opts?.localExcludedShas?.has(remote.docSha256)) continue;
		if (opts?.deletedTombstones?.has(remote.docId) || (remote.docSha256 && opts?.deletedTombstones?.has(remote.docSha256))) {
			continue;
		}
		const localBook =
			(remote.docSha256 ? localBySha.get(remote.docSha256) : undefined) ??
			(remote.docId ? localById.get(remote.docId) : undefined);
		const isMissing =
			!localBook ||
			(Boolean(remote.parsedReady) && !Boolean(localBook.parsedReady)) ||
			(Number(remote.figureCount) || 0) > (Number(localBook.figureCount) || 0);
		if (!isMissing) continue;
		const bytes = Math.max(0, Number(remote.totalBytes) || 0);
		estimatedMissingBytes += bytes;
		missingBooks.push({
			docId: remote.docId,
			docSha256: remote.docSha256,
			title: remote.title,
			courseSyncId: remote.courseSyncId ?? null,
			totalBytes: bytes,
			missingBytes: bytes,
			estimatedMissingBytes: bytes,
			...(peerKeyId ? { peerKeyId } : {}),
			parsedReady: Boolean(remote.parsedReady),
			figureCount: Math.max(0, Number(remote.figureCount) || 0),
		});
	}

	return { missingBooks, estimatedMissingBytes };
}

export function buildLocalExchangePayload(
	store: QdvlStore,
	opts: {
		peerKeyId: string;
		deviceName?: string;
		sinceUpdatedAt?: string | null;
		courses?: LanCourseSummary[];
		books?: LanRemoteBookSummary[];
		courseRenames?: LanCourseRenamePacket[];
		docRenames?: LanDocRenamePacket[];
		qdvlEvents?: LanQdvlEventPacket[];
		dataDir?: string;
	},
): LanControlExchangePayload {
	const dataDir = opts.dataDir;
	const exams: LanExamPacket[] = readExams(dataDir).map((e) => ({
		id: e.id,
		title: e.title,
		date: e.date,
		time: e.time,
		courseId: e.courseId,
		courseName: e.courseName,
		location: e.location,
		notes: e.notes,
		reminderDays: e.reminderDays,
		updatedAt: e.updatedAt,
	}));
	const examTombstones = readExamTombstones(dataDir);
	return {
		peerKeyId: opts.peerKeyId,
		deviceName: opts.deviceName,
		sentAt: new Date().toISOString(),
		courses: opts.courses ?? [],
		readingPositions: buildReadingPositionPackets(store, opts.sinceUpdatedAt),
		courseRenames: opts.courseRenames ?? [],
		docRenames: opts.docRenames ?? [],
		exams,
		examTombstones,
		qdvlEvents: opts.qdvlEvents ?? [],
		books: opts.books ?? [],
	};
}

export function applyLanControlExchange(
	store: QdvlStore,
	payload: LanControlExchangePayload,
	opts: ApplyLanExchangeOptions = {},
): LanControlExchangeResult {
	const peer = store.getLanPeer(payload.peerKeyId);
	if (!peer || peer.revokedAt) {
		throw new Error(`LAN peer ${payload.peerKeyId} is not paired or has been revoked`);
	}
	if (peer.paused) {
		throw new Error(`LAN peer ${payload.peerKeyId} is paused`);
	}

	const acceptedCourses = payload.courses.filter((c) =>
		store.isLanCourseAllowed(payload.peerKeyId, c.courseSyncId),
	);

	let appliedPositions = 0;
	let skippedPositions = 0;

	for (const pos of payload.readingPositions) {
		const courseAllowed = !pos.courseSyncId || store.isLanCourseAllowed(payload.peerKeyId, pos.courseSyncId);
		if (!courseAllowed) {
			skippedPositions++;
			continue;
		}
		const input: QdvlReadingPositionV2 = {
			docId: pos.docId,
			docTitle: pos.docId,
			courseSyncId: pos.courseSyncId ?? undefined,
			docSha256: pos.docSha256 ?? "",
			pageNo: pos.pageNo ?? 1,
			anchorText: pos.anchorText ?? undefined,
			scrollRatio: pos.scrollRatio ?? undefined,
			revision: pos.revision,
			originKeyId: pos.originKeyId,
			updatedAt: pos.updatedAt,
		};
		const before = store
			.listReadingPositions()
			.find((p) => (pos.docSha256 && p.docSha256 === pos.docSha256) || p.docId === pos.docId);
		const after = store.saveReadingPosition(input, { fromRemote: true });
		if (
			!before ||
			(after.revision ?? 0) > (before.revision ?? 0) ||
			after.updatedAt > before.updatedAt
		) {
			appliedPositions++;
		} else {
			skippedPositions++;
		}
	}

	let appliedCourseRenames = 0;
	for (const rename of payload.courseRenames ?? []) {
		if (!store.isLanCourseAllowed(payload.peerKeyId, rename.courseSyncId)) continue;
		const res = opts.onCourseRename?.(rename);
		if (res !== false) appliedCourseRenames++;
	}

	let appliedDocRenames = 0;
	for (const rename of payload.docRenames ?? []) {
		if (rename.courseSyncId && !store.isLanCourseAllowed(payload.peerKeyId, rename.courseSyncId)) continue;
		const res = opts.onDocRename?.(rename);
		if (res !== false) appliedDocRenames++;
	}

	const dataDir = opts.dataDir;
	let appliedExams = 0;
	let appliedExamTombstones = 0;
	const localTombstones = readExamTombstones(dataDir);
	const incomingTombstones = payload.examTombstones ?? {};
	let tombstonesChanged = false;

	for (const [examId, deletedAt] of Object.entries(incomingTombstones)) {
		const existingDeletedAt = localTombstones[examId];
		if (!existingDeletedAt || deletedAt > existingDeletedAt) {
			localTombstones[examId] = deletedAt;
			tombstonesChanged = true;
			if (deleteExam(examId, dataDir)) {
				appliedExamTombstones++;
			}
		}
	}
	if (tombstonesChanged) {
		writeExamTombstones(localTombstones, dataDir);
	}

	for (const remoteExam of payload.exams ?? []) {
		const tombstonedAt = localTombstones[remoteExam.id];
		if (tombstonedAt && tombstonedAt >= remoteExam.updatedAt) {
			continue;
		}
		const res = upsertSyncedExam(
			{
				...remoteExam,
				reminderDays: remoteExam.reminderDays ?? 3,
				createdAt: (remoteExam as { createdAt?: string }).createdAt ?? remoteExam.updatedAt,
			},
			dataDir,
		);
		if (res.applied) {
			appliedExams++;
		}
	}

	let appliedQdvlEvents = 0;
	for (const ev of payload.qdvlEvents ?? []) {
		const res = store.applyRemoteHandoffEvent({
			eventId: ev.eventId,
			kind: ev.kind,
			payload: ev.payload,
			deviceId: ev.deviceId,
			deviceLabel: ev.deviceLabel,
		});
		if (res.applied) {
			appliedQdvlEvents++;
		}
	}

	const remoteBooks = payload.books ?? [];
	const { missingBooks, estimatedMissingBytes } = computeMissingRemoteBooks(
		remoteBooks,
		opts.localBooks ?? [],
		payload.peerKeyId,
	);

	const ackSeq = `${payload.sentAt}:${appliedPositions}:${appliedExams}:${appliedQdvlEvents}`;
	store.ackPeerDelivery({
		peerKeyId: payload.peerKeyId,
		docSha256: "reading_positions",
		ackedRevision: appliedPositions,
	});
	if (appliedQdvlEvents > 0) {
		store.ackPeerDelivery({
			peerKeyId: payload.peerKeyId,
			docSha256: "qdvl_events",
			ackedRevision: appliedQdvlEvents,
		});
	}

	return {
		peerKeyId: payload.peerKeyId,
		acceptedCourses,
		appliedPositions,
		skippedPositions,
		appliedCourseRenames,
		appliedDocRenames,
		appliedExams,
		appliedExamTombstones,
		appliedQdvlEvents,
		remoteBooks,
		missingBooks,
		estimatedMissingBytes,
		ackSeq,
	};
}
