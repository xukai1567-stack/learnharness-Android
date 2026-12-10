import { NextResponse } from "next/server";
import {
	cleanupLibraryTemp,
	clearDocumentParsedCache,
	computeLibraryStorage,
	getLibraryManager,
	removeDocumentOriginal,
	StorageConflictError,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as { action?: string; docId?: string };
		const mgr = getLibraryManager();
		let freedBytes = 0;

		if (body.action === "temp") {
			freedBytes = await cleanupLibraryTemp(mgr);
		} else if (body.action === "parsed" && typeof body.docId === "string" && body.docId) {
			freedBytes = await clearDocumentParsedCache(mgr, body.docId);
		} else if (body.action === "original" && typeof body.docId === "string" && body.docId) {
			freedBytes = await removeDocumentOriginal(mgr, body.docId);
		} else {
			return NextResponse.json({ error: "Invalid cleanup action" }, { status: 400, headers: NO_STORE });
		}

		const storage = await computeLibraryStorage(mgr);
		return NextResponse.json({ ok: true, freedBytes, storage }, { headers: NO_STORE });
	} catch (error) {
		if (error instanceof StorageConflictError) {
			return NextResponse.json({ error: error.message }, { status: 409, headers: NO_STORE });
		}
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Cleanup failed" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
