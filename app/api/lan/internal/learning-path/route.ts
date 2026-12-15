import { NextResponse } from "next/server";
import {
	applyIncomingLearningPathBundle,
	exportLearningPathBundle,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const id = searchParams.get("id")?.trim();
		if (!id) {
			return NextResponse.json({ error: "id is required" }, { status: 400 });
		}
		const bundle = exportLearningPathBundle(id);
		if (!bundle) {
			return NextResponse.json({ error: "Learning path not found" }, { status: 404 });
		}
		return NextResponse.json(bundle);
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}

export async function POST(req: Request) {
	try {
		const body = await req.json();
		const result = applyIncomingLearningPathBundle(body);
		return NextResponse.json({ ok: true, ...result });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
