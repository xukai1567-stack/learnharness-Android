import { NextRequest, NextResponse } from "next/server";
import { QdvlStore } from "@/src/server";

export const runtime = "nodejs";

export async function GET() {
	const store = new QdvlStore();
	try {
		const peers = store.listLanPeers();
		const grants = peers.map((p) => ({
			peerKeyId: p.peerKeyId,
			courses: store.listLanCourseGrants(p.peerKeyId),
		}));
		return NextResponse.json({ peers, grants });
	} finally {
		store.close();
	}
}

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		action?: "pause" | "resume" | "revoke" | "grant";
		peerKeyId?: string;
		courseSyncId?: string;
		allowed?: boolean;
	};
	if (!body.peerKeyId || !body.action) {
		return NextResponse.json({ error: "peerKeyId and action are required" }, { status: 400 });
	}
	const store = new QdvlStore();
	try {
		if (body.action === "pause") {
			store.setLanPeerPaused(body.peerKeyId, true);
		} else if (body.action === "resume") {
			store.setLanPeerPaused(body.peerKeyId, false);
		} else if (body.action === "revoke") {
			store.revokeLanPeer(body.peerKeyId);
		} else if (body.action === "grant" && body.courseSyncId) {
			store.setLanCourseGrant(body.peerKeyId, body.courseSyncId, Boolean(body.allowed));
		} else {
			return NextResponse.json({ error: "Invalid action or missing courseSyncId" }, { status: 400 });
		}
		return NextResponse.json({
			peer: store.getLanPeer(body.peerKeyId),
			grants: store.listLanCourseGrants(body.peerKeyId),
		});
	} finally {
		store.close();
	}
}
