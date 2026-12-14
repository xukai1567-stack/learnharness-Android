import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { LIBRARY_DIR } from "@/config";
import { computeMissingTransferPlan, type FrozenTransferManifest } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		manifest?: FrozenTransferManifest;
		localExcludedDocIds?: string[];
		deletedDocTombstones?: string[];
	};
	if (!body.manifest?.docId) {
		return NextResponse.json({ error: "manifest.docId is required" }, { status: 400 });
	}
	const localDocDir = path.join(LIBRARY_DIR, "docs", body.manifest.docId);
	const plan = await computeMissingTransferPlan({
		manifest: body.manifest,
		localDocDir,
		localExcludedDocIds: new Set(body.localExcludedDocIds ?? []),
		deletedDocTombstones: new Set(body.deletedDocTombstones ?? []),
	});
	return NextResponse.json({ plan });
}
