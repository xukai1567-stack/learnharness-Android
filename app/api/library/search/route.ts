import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const url = new URL(request.url);
	const q = url.searchParams.get("q") ?? "";
	const docId = url.searchParams.get("docId") ?? undefined;
	const courseId = url.searchParams.get("courseId") ?? undefined;
	const limitRaw = Number(url.searchParams.get("limit") ?? "20");
	const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 20;

	const mgr = getLibraryManager();
	const hits = mgr.store.search(q, { docId, courseId, limit });
	return NextResponse.json({ hits }, { headers: { "Cache-Control": "no-store" } });
}
