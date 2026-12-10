import { NextResponse } from "next/server";
import { computeLibraryStorage, getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	try {
		const mgr = getLibraryManager();
		const storage = await computeLibraryStorage(mgr);
		return NextResponse.json({ storage }, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to compute library storage" },
			{ status: 500, headers: { "Cache-Control": "no-store" } },
		);
	}
}
