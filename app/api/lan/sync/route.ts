import { NextRequest, NextResponse } from "next/server";
import {
	applyLanControlExchange,
	buildLocalExchangePayload,
	createLanBridgeClient,
	LanBridgeError,
	QdvlStore,
	type LanControlExchangePayload,
	type LanMissingBookSummary,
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
		const requestedPeerKeyId = body.peerKeyId?.trim();
		const targetPeers = requestedPeerKeyId
			? [store.getLanPeer(requestedPeerKeyId)].filter((p): p is NonNullable<typeof p> => Boolean(p))
			: store.listLanPeers().filter((p) => !p.paused && !p.revokedAt);

		if (targetPeers.length === 0) {
			return NextResponse.json({
				ok: true,
				syncedPeers: 0,
				appliedPositions: 0,
				appliedExams: 0,
				appliedQdvlEvents: 0,
				missingBooks: [] as LanMissingBookSummary[],
				errors: [] as string[],
			});
		}

		const client = createLanBridgeClient();
		let totalPositions = 0;
		let totalExams = 0;
		let totalQdvl = 0;
		let syncedPeers = 0;
		const allMissingBooks: LanMissingBookSummary[] = [];
		const errors: string[] = [];

		for (const peer of targetPeers) {
			const host = body.host?.trim() || peer.lastHost || "";
			const port = typeof body.port === "number" && body.port > 0 ? body.port : (peer.lastPort ?? 0);
			try {
				const localPayload = buildLocalExchangePayload(store, {
					peerKeyId: peer.peerKeyId,
					sinceUpdatedAt: body.sinceUpdatedAt ?? null,
				});
				const bridgeRes = await client.exchangeWithPeer<{
					responsePayload?: LanControlExchangePayload;
				}>({
					peerKeyId: peer.peerKeyId,
					host,
					port,
					expectedCertSha256: body.expectedCertSha256?.trim() || peer.certSha256,
					payload: localPayload,
				});

				if (host && port > 0) {
					store.updateLanPeerEndpoint(peer.peerKeyId, host, port);
				}

				if (bridgeRes.responsePayload) {
					const merged = applyLanControlExchange(store, {
						...bridgeRes.responsePayload,
						peerKeyId: peer.peerKeyId,
					});
					totalPositions += merged.appliedPositions;
					totalExams += merged.appliedExams;
					totalQdvl += merged.appliedQdvlEvents;
					allMissingBooks.push(...merged.missingBooks);
					store.recordLanPeerSyncResult(
						peer.peerKeyId,
						`pos:${merged.appliedPositions},exams:${merged.appliedExams},qdvl:${merged.appliedQdvlEvents},missing:${merged.missingBooks.length}`,
					);
				}
				syncedPeers++;
			} catch (err) {
				errors.push(`${peer.displayName}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (syncedPeers === 0 && errors.length > 0) {
			return NextResponse.json(
				{
					ok: false,
					syncedPeers: 0,
					appliedPositions: 0,
					appliedExams: 0,
					appliedQdvlEvents: 0,
					missingBooks: allMissingBooks,
					errors,
					error: errors.join("；"),
				},
				{ status: 502 },
			);
		}

		return NextResponse.json({
			ok: errors.length === 0 || syncedPeers > 0,
			syncedPeers,
			appliedPositions: totalPositions,
			appliedExams: totalExams,
			appliedQdvlEvents: totalQdvl,
			missingBooks: allMissingBooks,
			errors,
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
