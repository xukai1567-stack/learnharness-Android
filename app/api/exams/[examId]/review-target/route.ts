import { NextResponse } from "next/server";
import { resolveExamReviewTarget } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_request: Request, context: { params: Promise<{ examId: string }> }) {
	try {
		const { examId } = await context.params;
		const target = resolveExamReviewTarget(examId);
		return NextResponse.json({ target }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "解析复习入口失败" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
