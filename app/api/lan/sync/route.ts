import { NextRequest, NextResponse } from "next/server";
import { buildReadingPositionPackets, QdvlStore } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as { sinceUpdatedAt?: string };
	const store = new QdvlStore();
	try {
		const readingPositions = buildReadingPositionPackets(store, body.sinceUpdatedAt ?? null);
		return NextResponse.json({
			ok: true,
			readingPositionsCount: readingPositions.length,
			readingPositions,
		});
	} finally {
		store.close();
	}
}
