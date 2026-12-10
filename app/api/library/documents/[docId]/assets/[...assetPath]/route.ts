import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { inferLibraryMimeType } from "@/src/core";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(
	_request: Request,
	context: { params: Promise<{ docId: string; assetPath: string[] }> },
) {
	try {
		const { docId, assetPath } = await context.params;
		const rel = assetPath.map(decodeURIComponent).join("/");
		const mgr = getLibraryManager();
		const absPath = mgr.resolveDocumentAssetPath(docId, rel);
		if (!absPath) {
			return NextResponse.json({ error: "Asset not found" }, { status: 404 });
		}
		const stat = await fsp.stat(absPath);
		const stream = fs.createReadStream(absPath);
		const webStream = Readable.toWeb(stream) as unknown as ReadableStream;
		return new Response(webStream, {
			status: 200,
			headers: {
				"Content-Type": inferLibraryMimeType(absPath),
				"Content-Length": String(stat.size),
				"Cache-Control": "private, max-age=3600",
			},
		});
	} catch {
		return NextResponse.json({ error: "Invalid asset path" }, { status: 400 });
	}
}
