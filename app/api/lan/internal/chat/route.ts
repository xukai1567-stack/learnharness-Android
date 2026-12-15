import { NextResponse } from "next/server";
import {
	applyIncomingChatRecord,
	getLibraryManager,
	getQdvlStore,
	readChatForSync,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const id = searchParams.get("id")?.trim();
		if (!id) {
			return NextResponse.json({ error: "id is required" }, { status: 400 });
		}
		const record = readChatForSync(id);
		if (!record) {
			return NextResponse.json({ error: "Chat not found" }, { status: 404 });
		}
		return NextResponse.json(record);
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	try {
		const body = await req.json();
		const peerKeyId = req.headers.get("x-lan-peer-key-id")?.trim();
		let peerName: string | undefined;
		if (peerKeyId) {
			const mgr = getLibraryManager();
			const qdvlStore = getQdvlStore(mgr.rootDir);
			peerName = qdvlStore.getLanPeer(peerKeyId)?.displayName;
		}
		const result = applyIncomingChatRecord(body, { peerName });
		return NextResponse.json({ ok: true, ...result });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
