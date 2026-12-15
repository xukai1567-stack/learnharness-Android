import { NextResponse } from "next/server";
import { getLibraryManager, getQdvlStore } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as {
			peerKeyId?: string;
			displayName?: string;
			certSha256?: string;
		};
		const peerKeyId = body.peerKeyId?.trim();
		const displayName = body.displayName?.trim() || peerKeyId;
		const certSha256 = body.certSha256?.trim() || "paired";
		if (!peerKeyId || !displayName) {
			return NextResponse.json({ error: "peerKeyId is required" }, { status: 400 });
		}

		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const peer = qdvlStore.upsertLanPeer({
			peerKeyId,
			displayName,
			certSha256,
			lastSeenAt: new Date().toISOString(),
		});

		const host = req.headers.get("x-lan-peer-host")?.trim();
		const portRaw = req.headers.get("x-lan-peer-port")?.trim();
		const port = portRaw ? Number(portRaw) : NaN;
		if (host && Number.isFinite(port) && port > 0) {
			qdvlStore.updateLanPeerEndpoint(peerKeyId, host, port);
		}

		return NextResponse.json({ ok: true, peer: qdvlStore.getLanPeer(peerKeyId) ?? peer });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
