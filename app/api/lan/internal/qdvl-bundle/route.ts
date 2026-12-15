import { NextResponse } from "next/server";
import {
	applyIncomingQdvlWorkspaceBundle,
	exportQdvlWorkspaceForSync,
	getLibraryManager,
	getQdvlStore,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
	try {
		const { searchParams } = new URL(req.url);
		const workspaceId = searchParams.get("workspaceId")?.trim();
		const courseId = searchParams.get("courseId")?.trim();
		if (!workspaceId || !courseId) {
			return NextResponse.json({ error: "workspaceId and courseId are required" }, { status: 400 });
		}
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const bundle = exportQdvlWorkspaceForSync(qdvlStore, workspaceId, courseId);
		if (!bundle) {
			return NextResponse.json({ error: "QDVL workspace bundle not found" }, { status: 404 });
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
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const result = applyIncomingQdvlWorkspaceBundle(qdvlStore, body);
		return NextResponse.json({ ok: true, result });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
