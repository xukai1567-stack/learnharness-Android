import crypto from "node:crypto";
import type { NextRequest } from "next/server";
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

export interface LanControlExchangePayload {
	peerKeyId: string;
	deviceName?: string;
	sentAt: string;
	courses: LanCourseSummary[];
	readingPositions: LanReadingPositionPacket[];
}

export interface LanControlExchangeResult {
	peerKeyId: string;
	acceptedCourses: LanCourseSummary[];
	appliedPositions: number;
	skippedPositions: number;
	ackSeq: string;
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

export function applyLanControlExchange(
	store: QdvlStore,
	payload: LanControlExchangePayload,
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
		const before = store.listReadingPositions().find((p) => p.docId === pos.docId);
		const after = store.saveReadingPosition(input);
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

	const ackSeq = `${payload.sentAt}:${appliedPositions}`;
	store.ackPeerDelivery({
		peerKeyId: payload.peerKeyId,
		docSha256: "reading_positions",
		ackedRevision: appliedPositions,
	});

	return {
		peerKeyId: payload.peerKeyId,
		acceptedCourses,
		appliedPositions,
		skippedPositions,
		ackSeq,
	};
}
