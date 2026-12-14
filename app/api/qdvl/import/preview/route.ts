import { NextResponse } from "next/server";
import { previewQdvlImport } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			questionMarkdown?: string;
			schoolAnswerMarkdown?: string;
			reviewAnswerMarkdown?: string;
			declaredCount?: number | string | null;
		};

		const questionMarkdown = typeof body.questionMarkdown === "string" ? body.questionMarkdown : "";
		if (!questionMarkdown.trim()) {
			return NextResponse.json(
				{ error: "questionMarkdown is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const parsedDeclared =
			body.declaredCount !== undefined && body.declaredCount !== null && body.declaredCount !== ""
				? Number(body.declaredCount)
				: undefined;

		const preview = previewQdvlImport({
			questionMarkdown,
			...(typeof body.schoolAnswerMarkdown === "string" && body.schoolAnswerMarkdown.trim()
				? { schoolAnswerMarkdown: body.schoolAnswerMarkdown }
				: {}),
			...(typeof body.reviewAnswerMarkdown === "string" && body.reviewAnswerMarkdown.trim()
				? { reviewAnswerMarkdown: body.reviewAnswerMarkdown }
				: {}),
			...(parsedDeclared !== undefined && Number.isFinite(parsedDeclared) && parsedDeclared > 0
				? { declaredCount: Math.round(parsedDeclared) }
				: {}),
		});

		return NextResponse.json({ preview }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to preview QDVL import" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
