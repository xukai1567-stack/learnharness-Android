import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { resolveAndroidShareFile } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(
	_request: Request,
	context: { params: Promise<{ shareId: string; index: string }> },
) {
	const { shareId, index } = await context.params;
	if (!/^\d+$/.test(index)) {
		return NextResponse.json(
			{ error: "Invalid file index" },
			{ status: 400, headers: NO_STORE },
		);
	}

	const resolved = resolveAndroidShareFile(shareId, Number(index));
	if (!resolved) {
		return NextResponse.json(
			{ error: "Shared file not found" },
			{ status: 404, headers: NO_STORE },
		);
	}

	const stream = fs.createReadStream(resolved.absPath);
	const webStream = Readable.toWeb(stream) as unknown as ReadableStream;
	return new Response(webStream, {
		status: 200,
		headers: {
			"Content-Type": resolved.mimeType,
			"Content-Length": String(resolved.size),
			"Cache-Control": "no-store",
			"Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(resolved.name)}`,
		},
	});
}
