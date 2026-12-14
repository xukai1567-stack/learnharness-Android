import { NextResponse } from "next/server";
import { listQdvlQuestions } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
		const courseId = url.searchParams.get("courseId")?.trim() || undefined;
		const examId = url.searchParams.get("examId")?.trim() || null;

		if (!workspaceId && !courseId) {
			return NextResponse.json(
				{ error: "courseId or workspaceId query parameter is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = listQdvlQuestions({ workspaceId, courseId, examId });
		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to load QDVL questions" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
