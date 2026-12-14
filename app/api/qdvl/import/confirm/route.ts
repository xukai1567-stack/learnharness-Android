import { NextResponse } from "next/server";
import type { QdvlImportPreview } from "@/src/core";
import { confirmQdvlImport } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			workspaceId?: string;
			courseId?: string;
			examId?: string | null;
			title?: string;
			preview?: QdvlImportPreview;
			questionMarkdown?: string;
			schoolAnswerMarkdown?: string;
			reviewAnswerMarkdown?: string;
			declaredCount?: number | string | null;
		};

		const parsedDeclared =
			body.declaredCount !== undefined && body.declaredCount !== null && body.declaredCount !== ""
				? Number(body.declaredCount)
				: undefined;

		const result = confirmQdvlImport({
			...(typeof body.workspaceId === "string" && body.workspaceId.trim()
				? { workspaceId: body.workspaceId.trim() }
				: {}),
			...(typeof body.courseId === "string" && body.courseId.trim()
				? { courseId: body.courseId.trim() }
				: {}),
			...(body.examId !== undefined ? { examId: body.examId ? String(body.examId) : null } : {}),
			...(typeof body.title === "string" ? { title: body.title } : {}),
			...(body.preview ? { preview: body.preview } : {}),
			...(typeof body.questionMarkdown === "string" ? { questionMarkdown: body.questionMarkdown } : {}),
			...(typeof body.schoolAnswerMarkdown === "string"
				? { schoolAnswerMarkdown: body.schoolAnswerMarkdown }
				: {}),
			...(typeof body.reviewAnswerMarkdown === "string"
				? { reviewAnswerMarkdown: body.reviewAnswerMarkdown }
				: {}),
			...(parsedDeclared !== undefined && Number.isFinite(parsedDeclared) && parsedDeclared > 0
				? { declaredCount: Math.round(parsedDeclared) }
				: {}),
		});

		return NextResponse.json(result, { status: 201, headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to confirm QDVL import" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
