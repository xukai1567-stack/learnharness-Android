import { NextResponse } from "next/server";
import {
	cleanupLibraryTemp,
	clearDocumentParsedCache,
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

		if (body.action === "purge_parsed_originals") {
			if (typeof body.docId === "string" && body.docId.trim()) {
				const result = await mgr.purgeParsedOriginalPdf(body.docId.trim());
				const summary = await mgr.getStorageSummary();
				return NextResponse.json(
					{
						ok: true,
						purged: result.purged,
						freedBytes: result.freedBytes,
						reason: result.reason,
						summary,
						storage: summary,
					},
					{ headers: NO_STORE },
				);
			}
			const result = await mgr.purgeAllParsedOriginalPdfs();
			const summary = await mgr.getStorageSummary();
			return NextResponse.json(
				{
					ok: true,
					purgedCount: result.purgedCount,
					freedBytes: result.freedBytes,
					docIds: result.docIds,
					summary,
					storage: summary,
				},
				{ headers: NO_STORE },
			);
		}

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

		const storage = await mgr.getStorageSummary();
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
