import { NextResponse } from "next/server";
import {
	getLibraryManager,
	LAN_CHUNK_SIZE,
	readLibraryDocTransferChunk,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const docId = searchParams.get("docId")?.trim();
		const relPath = searchParams.get("relPath")?.trim();
		const offset = Number(searchParams.get("offset") ?? 0);
		const length = Number(searchParams.get("length") ?? LAN_CHUNK_SIZE);
		if (!docId || !relPath) {
			return NextResponse.json({ error: "docId and relPath are required" }, { status: 400 });
		}
		const mgr = getLibraryManager();
		const chunk = await readLibraryDocTransferChunk(mgr, docId, relPath, offset, length);
		return NextResponse.json({
			dataBase64: chunk.data.toString("base64"),
			sha256: chunk.sha256,
			eof: chunk.eof,
		});
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
