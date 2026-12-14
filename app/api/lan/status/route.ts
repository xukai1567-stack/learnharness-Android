import { NextResponse } from "next/server";
import { getSyncMode, QdvlStore } from "@/src/server";

export const runtime = "nodejs";

export async function GET() {
	const store = new QdvlStore();
	try {
		const mode = getSyncMode();
		const peers = store.listLanPeers();
		return NextResponse.json({
			syncMode: mode,
			lanEnabled: mode === "lan_only",
			bridgeConfigured: Boolean(process.env.LH_LAN_BRIDGE_PORT?.trim()),
			peersCount: peers.length,
			activePeersCount: peers.filter((p) => !p.paused && !p.revokedAt).length,
			peers,
		});
	} finally {
		store.close();
	}
}
