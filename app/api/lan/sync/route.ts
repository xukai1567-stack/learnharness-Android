import { NextRequest, NextResponse } from "next/server";
import {
	applyLanControlExchange,
	buildLocalExchangePayload,
	buildReadingPositionPackets,
	createLanBridgeClient,
	LanBridgeError,
	QdvlStore,
	type LanControlExchangePayload,
} from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		peerKeyId?: string;
		host?: string;
		port?: number;
		expectedCertSha256?: string;
		sinceUpdatedAt?: string;
	};
	const store = new QdvlStore();
	try {
		const peerKeyId = body.peerKeyId?.trim();
		const peer = peerKeyId ? store.getLanPeer(peerKeyId) : null;
		const host = body.host?.trim() || peer?.lastHost || "";
		const port = typeof body.port === "number" && body.port > 0 ? body.port : (peer?.lastPort ?? 0);

		if (!peerKeyId || !host || !port) {
			const readingPositions = buildReadingPositionPackets(store, body.sinceUpdatedAt ?? null);
			return NextResponse.json({
				ok: true,
				readingPositionsCount: readingPositions.length,
				readingPositions,
			});
		}

		const localPayload = buildLocalExchangePayload(store, {
			peerKeyId,
			sinceUpdatedAt: body.sinceUpdatedAt ?? null,
		});
		const client = createLanBridgeClient();
		const bridgeRes = await client.exchangeWithPeer<{
			responsePayload?: LanControlExchangePayload;
		}>({
			peerKeyId,
			host,
			port,
			expectedCertSha256: body.expectedCertSha256?.trim() || peer?.certSha256,
			payload: localPayload,
		});

		store.updateLanPeerEndpoint(peerKeyId, host, port);

		const remotePayload = bridgeRes.responsePayload;
		if (!remotePayload) {
			return NextResponse.json({
				ok: true,
				peerKeyId,
				sentPositionsCount: localPayload.readingPositions.length,
			});
		}

		const merged = applyLanControlExchange(store, remotePayload);
		store.recordLanPeerSyncResult(
			peerKeyId,
			`pos:${merged.appliedPositions},exams:${merged.appliedExams},qdvl:${merged.appliedQdvlEvents},missing:${merged.missingBooks.length}`,
		);
		return NextResponse.json({
			ok: true,
			...merged,
		});
	} catch (err) {
		if (err instanceof LanBridgeError) {
			return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	} finally {
		store.close();
	}
}
