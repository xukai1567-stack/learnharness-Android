import { NextResponse } from "next/server";
import { getLibraryManager, getQdvlStore } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const includeRevoked = searchParams.get("includeRevoked") === "1";
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const peers = qdvlStore.listLanPeers({ includeRevoked });
		return NextResponse.json({ peers });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as {
			action?: string;
			peerKeyId?: string;
			selfPeerKeyId?: string;
			preferredPeerKeyIds?: string[];
		};
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);

		if (body.action === "prune_duplicates") {
			const pruned = qdvlStore.deduplicateLanPeers({
				selfPeerKeyId: body.selfPeerKeyId,
				preferredPeerKeyIds: body.preferredPeerKeyIds,
			});
			return NextResponse.json({ ok: true, pruned, peers: qdvlStore.listLanPeers() });
		}

		return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}

export async function PATCH(req: Request) {
	try {
		const body = (await req.json()) as {
			peerKeyId?: string;
			paused?: boolean;
			revoked?: boolean;
		};
		const peerKeyId = body.peerKeyId?.trim();
		if (!peerKeyId) {
			return NextResponse.json({ error: "peerKeyId is required" }, { status: 400 });
		}
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		let peer = qdvlStore.getLanPeer(peerKeyId);
		if (!peer) {
			return NextResponse.json({ error: "Peer not found" }, { status: 404 });
		}
		if (typeof body.paused === "boolean") {
			peer = qdvlStore.setLanPeerPaused(peerKeyId, body.paused);
		}
		if (body.revoked === true) {
			peer = qdvlStore.revokeLanPeer(peerKeyId);
		}
		return NextResponse.json({ ok: true, peer });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
