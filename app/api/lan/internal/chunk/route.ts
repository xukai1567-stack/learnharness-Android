import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { LIBRARY_DIR } from "@/config";
import { LAN_CHUNK_SIZE, readDocTransferChunk, verifyLanInternalToken } from "@/src/server";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
	const auth = verifyLanInternalToken(req);
	if (!auth.ok) {
		return NextResponse.json({ error: auth.error }, { status: auth.status });
	}
	const docId = req.nextUrl.searchParams.get("docId")?.trim();
	const relPath = req.nextUrl.searchParams.get("relPath")?.trim();
	const offset = Number(req.nextUrl.searchParams.get("offset") ?? "0");
	const length = Number(req.nextUrl.searchParams.get("length") ?? String(LAN_CHUNK_SIZE));

	if (!docId || docId.includes("..") || docId.includes("/") || docId.includes("\\")) {
		return NextResponse.json({ error: "Invalid docId" }, { status: 400 });
	}
	if (!relPath) {
		return NextResponse.json({ error: "relPath is required" }, { status: 400 });
	}
	if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(length) || length <= 0) {
		return NextResponse.json({ error: "Invalid offset or length" }, { status: 400 });
	}

	const docDir = path.join(LIBRARY_DIR, "docs", docId);
	try {
		const chunk = await readDocTransferChunk(docDir, relPath, offset, length);
		return new NextResponse(new Uint8Array(chunk.data), {
			status: 200,
			headers: {
				"content-type": "application/octet-stream",
				"content-length": String(chunk.length),
				"x-total-bytes": String(chunk.totalBytes),
				"x-chunk-offset": String(chunk.offset),
			},
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const status = msg.includes("path") || msg.includes("traversal") ? 400 : 404;
		return NextResponse.json({ error: msg }, { status });
	}
}
