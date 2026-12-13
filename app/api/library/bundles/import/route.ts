import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { PATHS } from "@/config";
import { sanitizeFilename } from "@/src/core";
import { getLibraryManager, importDocumentBundle } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function isAllowedUploadPath(filePath: string, libraryRoot: string): boolean {
	const resolved = path.resolve(filePath);
	const allowedRoots = [
		path.resolve(PATHS.data, "imports"),
		path.resolve(libraryRoot, "tmp"),
		path.resolve(os.tmpdir()),
	];
	return allowedRoots.some((root) => resolved.startsWith(root + path.sep) || resolved === root);
}

export async function POST(request: Request) {
	try {
		const mgr = getLibraryManager();
		const contentType = request.headers.get("content-type") ?? "";

		if (contentType.includes("application/json")) {
			const body = (await request.json()) as { path?: string; courseId?: string | null };
			if (!body.path || typeof body.path !== "string") {
				return NextResponse.json({ error: "Missing bundle path" }, { status: 400, headers: NO_STORE });
			}
			if (!isAllowedUploadPath(body.path, mgr.rootDir)) {
				return NextResponse.json({ error: "Forbidden bundle path" }, { status: 403, headers: NO_STORE });
			}
			const result = await importDocumentBundle(mgr, body.path, {
				courseId: body.courseId ?? null,
				ensureCourseByName: body.courseId === undefined || body.courseId === null,
			});
			return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
		}

		const form = await request.formData();
		const file = form.get("file");
		const courseIdRaw = form.get("courseId");
		const courseId = typeof courseIdRaw === "string" && courseIdRaw.trim() ? courseIdRaw.trim() : null;

		if (!file || !(file instanceof File)) {
			return NextResponse.json({ error: "No bundle file uploaded" }, { status: 400, headers: NO_STORE });
		}

		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-bundle-up-"));
		const tmpZip = path.join(tmpDir, sanitizeFilename(file.name || "bundle.lhdoc.zip"));
		try {
			const buf = Buffer.from(await file.arrayBuffer());
			await fsp.writeFile(tmpZip, buf);
			const result = await importDocumentBundle(mgr, tmpZip, {
				courseId,
				ensureCourseByName: courseId === null,
			});
			return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to import bundle" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
