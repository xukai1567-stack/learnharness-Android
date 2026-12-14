import { NextResponse } from "next/server";
import type { QdvlCheckpoint } from "@/src/core";
import { getQdvlCheckpoint, saveQdvlCheckpoint } from "@/src/server";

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

		const result = getQdvlCheckpoint({ workspaceId, courseId, examId });
		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to load checkpoint" },
			{ status: 500, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			workspaceId?: string;
			courseId?: string;
			examId?: string | null;
			currentQuestionId?: string | null;
			mode?: QdvlCheckpoint["mode"];
			step?: QdvlCheckpoint["step"];
			masked?: boolean;
			hintLevel?: number;
			draftChoiceIds?: string[];
			draftNote?: string;
		};

		const result = saveQdvlCheckpoint({
			...(typeof body.workspaceId === "string" && body.workspaceId.trim()
				? { workspaceId: body.workspaceId.trim() }
				: {}),
			...(typeof body.courseId === "string" && body.courseId.trim()
				? { courseId: body.courseId.trim() }
				: {}),
			...(body.examId !== undefined ? { examId: body.examId ? String(body.examId) : null } : {}),
			currentQuestionId: body.currentQuestionId ? String(body.currentQuestionId) : null,
			mode: body.mode === "question_first" ? "question_first" : "visual_first",
			step: (["explore", "recall", "answer", "feedback"].includes(String(body.step))
				? String(body.step)
				: "explore") as QdvlCheckpoint["step"],
			masked: Boolean(body.masked),
			hintLevel: Number.isFinite(Number(body.hintLevel)) ? Number(body.hintLevel) : 0,
			draftChoiceIds: Array.isArray(body.draftChoiceIds) ? body.draftChoiceIds.map(String) : [],
			draftNote: typeof body.draftNote === "string" ? body.draftNote : "",
		});

		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to save checkpoint" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
