import { NextResponse } from "next/server";
import {
	createLanBridgeClient,
	getLibraryManager,
	getQdvlStore,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
	try {
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const peers = qdvlStore.listLanPeers({ includeRevoked: false });
		let bridgeHealth: Record<string, unknown> = { ok: false };
		try {
			const bridge = createLanBridgeClient();
			bridgeHealth = await bridge.health();
		} catch (err) {
			bridgeHealth = {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
		return NextResponse.json({
			ok: true,
			bridge: bridgeHealth,
			peers,
		});
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
