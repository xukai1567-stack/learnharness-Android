import { NextResponse } from "next/server";
import { buildLearningPathBridgeIndex, getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	const index = buildLearningPathBridgeIndex(getLibraryManager());
	return NextResponse.json(index, { headers: { "Cache-Control": "no-store" } });
}
