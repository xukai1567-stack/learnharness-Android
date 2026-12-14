import { NextResponse } from "next/server";
import {
	getQdvlStore,
	getSyncMode,
	getWebdavSwitchPreview,
	setSyncMode,
	type SyncMode,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: Request) {
	try {
		const url = new URL(req.url);
		const mode = getSyncMode();
		if (url.searchParams.get("preview") === "webdav") {
			const preview = getWebdavSwitchPreview({ qdvlStore: getQdvlStore() });
			return NextResponse.json({ mode, preview }, { headers: NO_STORE });
		}
		return NextResponse.json({ mode }, { headers: NO_STORE });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
	}
}

export async function POST(req: Request) {
	try {
		const body = (await req.json().catch(() => ({}))) as { mode?: unknown };
		const requested = body.mode;
		if (requested !== "off" && requested !== "lan_only" && requested !== "webdav") {
			return NextResponse.json(
				{ error: "mode must be one of: off, lan_only, webdav" },
				{ status: 400, headers: NO_STORE },
			);
		}
		const mode = setSyncMode(requested as SyncMode);
		return NextResponse.json({ ok: true, mode }, { headers: NO_STORE });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
	}
}
