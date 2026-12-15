import { NextResponse } from "next/server";
import {
	buildLibraryDocTransferManifest,
	getLibraryManager,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const docId = searchParams.get("docId")?.trim();
		if (!docId) {
			return NextResponse.json({ error: "docId is required" }, { status: 400 });
		}
		const mgr = getLibraryManager();
		const manifest = await buildLibraryDocTransferManifest(mgr, docId);
		return NextResponse.json(manifest);
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
