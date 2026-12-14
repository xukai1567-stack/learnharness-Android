import { NextRequest, NextResponse } from "next/server";
import { QdvlStore, setSyncMode } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		peerKeyId?: string;
		deviceName?: string;
		fingerprint?: string;
		host?: string;
		port?: number;
	};
	const peerKeyId = body.peerKeyId?.trim();
	const fingerprint = (body.fingerprint || peerKeyId)?.trim();
	if (!peerKeyId || !fingerprint) {
		return NextResponse.json(
			{ error: "peerKeyId is required" },
			{ status: 400 },
		);
	}
	const store = new QdvlStore();
	try {
		let peer = store.upsertLanPeer({
			peerKeyId,
			displayName: body.deviceName || "Android Device",
			certSha256: fingerprint,
		});
		if (body.host?.trim() && typeof body.port === "number" && body.port > 0) {
			peer = store.updateLanPeerEndpoint(peerKeyId, body.host.trim(), body.port) ?? peer;
		}
		setSyncMode("lan_only");
		return NextResponse.json({ peer, syncMode: "lan_only" });
	} finally {
		store.close();
	}
}
