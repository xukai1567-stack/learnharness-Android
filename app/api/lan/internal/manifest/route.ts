import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { LIBRARY_DIR } from "@/config";
import { buildDocTransferManifest, verifyLanInternalToken } from "@/src/server";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
	const auth = verifyLanInternalToken(req);
	if (!auth.ok) {
		return NextResponse.json({ error: auth.error }, { status: auth.status });
	}
	const docId = req.nextUrl.searchParams.get("docId")?.trim();
	const courseSyncId = req.nextUrl.searchParams.get("courseSyncId")?.trim() || null;
	if (!docId || docId.includes("..") || docId.includes("/") || docId.includes("\\")) {
		return NextResponse.json({ error: "Invalid docId" }, { status: 400 });
	}
	const docDir = path.join(LIBRARY_DIR, "docs", docId);
	if (!fs.existsSync(docDir)) {
		return NextResponse.json({ error: "Document not found" }, { status: 404 });
	}
	const manifest = await buildDocTransferManifest(docDir, docId, courseSyncId);
	return NextResponse.json({ ok: true, manifest });
}
