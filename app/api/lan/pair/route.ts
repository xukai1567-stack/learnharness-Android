import { NextRequest, NextResponse } from "next/server";
import { QdvlStore } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		peerKeyId?: string;
		deviceName?: string;
		fingerprint?: string;
	};
	if (!body.peerKeyId || !body.fingerprint) {
		return NextResponse.json(
			{ error: "peerKeyId and fingerprint are required" },
			{ status: 400 },
		);
	}
	const store = new QdvlStore();
	try {
		const peer = store.upsertLanPeer({
			peerKeyId: body.peerKeyId,
			displayName: body.deviceName || "Android Device",
			certSha256: body.fingerprint,
		});
		return NextResponse.json({ peer });
	} finally {
		store.close();
	}
}
