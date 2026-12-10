import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
	getLibraryManager,
	PageRenderUnavailableError,
	renderLibraryPdfPage,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(
	request: Request,
	context: { params: Promise<{ docId: string; pageNo: string }> },
) {
	try {
		const { docId, pageNo: pageNoRaw } = await context.params;
		const pageNo = Number.parseInt(pageNoRaw, 10);
		if (!Number.isInteger(pageNo) || pageNo < 1 || String(pageNo) !== pageNoRaw) {
			return NextResponse.json(
				{ error: "Invalid page number", code: "out_of_range" },
				{ status: 400 },
			);
		}
		const mgr = getLibraryManager();
		const { absPath, pageCount } = await renderLibraryPdfPage(mgr, docId, pageNo, request.signal);
		const stat = await fsp.stat(absPath);
		const stream = fs.createReadStream(absPath);
		const webStream = Readable.toWeb(stream) as unknown as ReadableStream;
		return new Response(webStream, {
			status: 200,
			headers: {
				"Content-Type": "image/png",
				"Content-Length": String(stat.size),
				"Cache-Control": "private, max-age=86400",
				"X-LH-Page-Count": String(pageCount),
			},
		});
	} catch (error) {
		if (error instanceof PageRenderUnavailableError) {
			const status = error.code === "not_found" ? 404 : error.code === "out_of_range" ? 400 : 409;
			return NextResponse.json({ error: error.message, code: error.code }, { status });
		}
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to render PDF page" },
			{ status: 500 },
		);
	}
}
