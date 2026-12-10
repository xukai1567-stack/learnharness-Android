import { NextResponse } from "next/server";
import type { ParseJobState } from "@/src/core";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const url = new URL(request.url);
	const docId = url.searchParams.get("docId") ?? undefined;
	const state = (url.searchParams.get("state") ?? undefined) as ParseJobState | undefined;
	const mgr = getLibraryManager();
	return NextResponse.json(
		{ jobs: mgr.store.listJobs({ docId, state, limit: 100 }) },
		{ headers: { "Cache-Control": "no-store" } },
	);
}
