import { NextResponse } from "next/server";
import {
	createLanBridgeClient,
	getLibraryManager,
	getQdvlStore,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as {
			qrJson?: string;
			host?: string;
			port?: number;
			token?: string;
			peerKeyId?: string;
			displayName?: string;
			certSha256?: string;
		};
		const parsed = body.qrJson ? (JSON.parse(body.qrJson) as typeof body) : body;
		const host = parsed.host?.trim();
		const port = Number(parsed.port);
		const token = parsed.token?.trim();
		const peerKeyId = parsed.peerKeyId?.trim();
		if (!host || !Number.isFinite(port) || !token || !peerKeyId) {
			return NextResponse.json(
				{ error: "host, port, token, and peerKeyId are required" },
				{ status: 400 },
			);
		}

		const bridge = createLanBridgeClient();
		const bridgeRes = await bridge.pairWithPeer({
			host,
			port,
			token,
			peerKeyId,
			displayName: parsed.displayName,
			certSha256: parsed.certSha256,
		});

		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const peer = qdvlStore.upsertLanPeer({
			peerKeyId,
			displayName:
				(typeof bridgeRes.displayName === "string" && bridgeRes.displayName) ||
				parsed.displayName ||
				peerKeyId,
			certSha256:
				(typeof bridgeRes.certSha256 === "string" && bridgeRes.certSha256) ||
				parsed.certSha256 ||
				"paired",
			lastSeenAt: new Date().toISOString(),
		});
		qdvlStore.updateLanPeerEndpoint(peerKeyId, host, port);
		qdvlStore.deduplicateLanPeers({ preferredPeerKeyIds: [peerKeyId] });

		return NextResponse.json({ ok: true, peer: qdvlStore.getLanPeer(peerKeyId) ?? peer });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
