import { NextRequest, NextResponse } from "next/server";
import { QdvlStore, setSyncMode, verifyLanInternalToken } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const auth = verifyLanInternalToken(req);
	if (!auth.ok) {
		return NextResponse.json({ error: auth.error }, { status: auth.status });
	}
	const body = (await req.json().catch(() => null)) as {
		peerKeyId?: string;
		displayName?: string;
		deviceName?: string;
		certSha256?: string;
		host?: string;
		port?: number;
	} | null;

	const peerKeyId = body?.peerKeyId?.trim() || req.headers.get("x-lan-peer-key-id")?.trim();
	const displayName = body?.displayName?.trim() || body?.deviceName?.trim() || "LAN Peer";
	const certSha256 = (body?.certSha256 || peerKeyId)?.trim();
	if (!peerKeyId || !certSha256) {
		return NextResponse.json({ error: "peerKeyId is required" }, { status: 400 });
	}

	const store = new QdvlStore();
	try {
		let peer = store.upsertLanPeer({
			peerKeyId,
			displayName,
			certSha256,
			paused: false,
			revokedAt: null,
			lastSeenAt: new Date().toISOString(),
		});
		if (body?.host?.trim() && typeof body.port === "number" && body.port > 0) {
			peer = store.updateLanPeerEndpoint(peerKeyId, body.host.trim(), body.port) ?? peer;
		}
		const syncMode = setSyncMode("lan_only");
		return NextResponse.json({ ok: true, syncMode, peer });
	} finally {
		store.close();
	}
}
