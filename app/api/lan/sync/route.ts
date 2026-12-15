import { NextResponse } from "next/server";
import {
	createLanBridgeClient,
	getLibraryManager,
	getQdvlStore,
	runBidirectionalPeerSync,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	try {
		const body = (await req.json().catch(() => ({}))) as {
			peerKeyId?: string;
			host?: string;
			port?: number;
		};
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const bridge = createLanBridgeClient();

		const peers = body.peerKeyId
			? [qdvlStore.getLanPeer(body.peerKeyId)].filter((p): p is NonNullable<typeof p> => Boolean(p))
			: qdvlStore.listLanPeers({ includeRevoked: false }).filter((p) => !p.paused);

		if (peers.length === 0) {
			return NextResponse.json({ ok: true, syncedPeers: 0, results: [] });
		}

		const results = [];
		for (const peer of peers) {
			const host = body.host?.trim() || peer.lastHost;
			const port = body.port ? Number(body.port) : peer.lastPort;
			if (!host || !port) continue;
			const res = await runBidirectionalPeerSync({
				store: qdvlStore,
				bridge,
				peerKeyId: peer.peerKeyId,
				host,
				port,
			});
			results.push({ peerKeyId: peer.peerKeyId, ...res });
		}

		return NextResponse.json({
			ok: true,
			syncedPeers: results.length,
			results,
		});
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
