import { NextRequest, NextResponse } from "next/server";
import {
	applyLanControlExchange,
	buildLocalExchangePayload,
	QdvlStore,
	verifyLanInternalToken,
	type LanControlExchangePayload,
} from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const auth = verifyLanInternalToken(req);
	if (!auth.ok) {
		return NextResponse.json({ error: auth.error }, { status: auth.status });
	}
	const payload = (await req.json().catch(() => null)) as LanControlExchangePayload | null;
	if (!payload?.peerKeyId) {
		return NextResponse.json({ error: "Invalid control exchange payload" }, { status: 400 });
	}
	const authenticatedPeerKeyId = req.headers.get("x-lan-peer-key-id")?.trim() || payload.peerKeyId;
	const store = new QdvlStore();
	try {
		if (req.headers.get("x-lan-peer-key-id")?.trim()) {
			const existingPeer = store.getLanPeer(authenticatedPeerKeyId);
			if (!existingPeer) {
				store.upsertLanPeer({
					peerKeyId: authenticatedPeerKeyId,
					displayName: "LAN Peer",
					certSha256: authenticatedPeerKeyId,
					paused: false,
					revokedAt: null,
					lastSeenAt: new Date().toISOString(),
				});
			}
		}
		const normalizedPayload: LanControlExchangePayload = {
			...payload,
			peerKeyId: authenticatedPeerKeyId,
		};
		const result = applyLanControlExchange(store, normalizedPayload);
		const responsePayload = buildLocalExchangePayload(store, {
			peerKeyId: authenticatedPeerKeyId,
		});
		store.recordLanPeerSyncResult(
			authenticatedPeerKeyId,
			`pos:${result.appliedPositions},exams:${result.appliedExams},qdvl:${result.appliedQdvlEvents}`,
		);
		return NextResponse.json({
			...result,
			responsePayload,
		});
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 403 },
		);
	} finally {
		store.close();
	}
}
