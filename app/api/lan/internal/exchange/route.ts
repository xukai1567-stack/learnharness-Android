import { NextResponse } from "next/server";
import {
	applyFullLanExchange,
	buildFullLanExchange,
	getLibraryManager,
	getQdvlStore,
	type FullLanExchangePayload,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	try {
		const payload = (await req.json()) as FullLanExchangePayload;
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);

		applyFullLanExchange({
			store: qdvlStore,
			payload,
		});

		const responsePayload = buildFullLanExchange({
			store: qdvlStore,
			peerKeyId: payload.peerKeyId,
		});

		return NextResponse.json(responsePayload);
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
