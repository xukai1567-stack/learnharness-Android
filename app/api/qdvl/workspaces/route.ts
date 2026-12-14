import { NextResponse } from "next/server";
import { getQdvlStore } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const courseId = url.searchParams.get("courseId")?.trim() || undefined;
		const workspaces = getQdvlStore().listWorkspaces(courseId);
		return NextResponse.json({ workspaces }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to list QDVL workspaces" },
			{ status: 500, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			courseId?: string;
			examId?: string | null;
			title?: string;
		};
		const courseId = typeof body.courseId === "string" ? body.courseId.trim() : "";
		if (!courseId) {
			return NextResponse.json({ error: "courseId is required" }, { status: 400, headers: NO_STORE });
		}
		const workspace = getQdvlStore().getOrCreateWorkspace(
			courseId,
			body.examId ? String(body.examId) : null,
			typeof body.title === "string" ? body.title : undefined,
		);
		return NextResponse.json({ workspace }, { status: 201, headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to create QDVL workspace" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
