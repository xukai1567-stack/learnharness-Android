import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { exportDocumentBundle, getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(
	_request: Request,
	context: { params: Promise<{ docId: string }> },
) {
	let tmpZipPath: string | null = null;
	try {
		const { docId } = await context.params;
		const mgr = getLibraryManager();
		tmpZipPath = path.join(mgr.rootDir, "tmp", `bundle-export-${docId}-${Date.now()}.lhdoc.zip`);
		const { filename, sizeBytes } = await exportDocumentBundle(mgr, docId, tmpZipPath);
		const fileToClean = tmpZipPath;
		const stream = fs.createReadStream(fileToClean);
		stream.once("close", () => {
			void fsp.rm(fileToClean, { force: true }).catch(() => {});
		});
		stream.once("error", () => {
			void fsp.rm(fileToClean, { force: true }).catch(() => {});
		});
		const webStream = Readable.toWeb(stream) as unknown as ReadableStream;
		const encodedName = encodeURIComponent(filename);
		return new Response(webStream, {
			status: 200,
			headers: {
				"Content-Type": "application/zip",
				"Content-Length": String(sizeBytes),
				"Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
				"Cache-Control": "no-store",
			},
		});
	} catch (error) {
		if (tmpZipPath) void fsp.rm(tmpZipPath, { force: true }).catch(() => {});
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Export bundle failed" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}
