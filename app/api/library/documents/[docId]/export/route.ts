import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const format = new URL(request.url).searchParams.get("format") ?? "markdown";
	const mgr = getLibraryManager();
	const doc = mgr.store.getDocument(docId);
	if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404 });

	if (format === "original") {
		const origAbs = mgr.resolveOriginalFilePath(docId);
		if (!origAbs) return NextResponse.json({ error: "Original file missing" }, { status: 404 });
		const stat = await fsp.stat(origAbs);
		const stream = fs.createReadStream(origAbs);
		const webStream = Readable.toWeb(stream) as unknown as ReadableStream;
		const encodedName = encodeURIComponent(doc.originalFilename);
		return new Response(webStream, {
			status: 200,
			headers: {
				"Content-Type": doc.mimeType || "application/octet-stream",
				"Content-Length": String(stat.size),
				"Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
				"Cache-Control": "no-store",
			},
		});
	}

	const markdown = await mgr.readDocumentMarkdown(docId);
	if (markdown === null) {
		return NextResponse.json({ error: "Document has not been parsed to Markdown yet" }, { status: 404 });
	}
	const encodedName = encodeURIComponent(`${doc.title}.md`);
	return new Response(markdown, {
		status: 200,
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
			"Cache-Control": "no-store",
		},
	});
}
