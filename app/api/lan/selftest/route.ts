import { NextResponse } from "next/server";
import {
	createLanBridgeClient,
	getLibraryManager,
	getQdvlStore,
	runLanSelfTest,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
	try {
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const bridge = createLanBridgeClient();
		const result = await runLanSelfTest({ store: qdvlStore, bridge, mgr });
		return NextResponse.json(result, { status: result.ok ? 200 : 500 });
	} catch (err) {
		return NextResponse.json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
