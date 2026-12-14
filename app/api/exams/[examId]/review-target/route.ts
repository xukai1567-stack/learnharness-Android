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

type ReviewClientHistory = NonNullable<Parameters<typeof resolveExamReviewTarget>[1]>["clientHistory"];

export async function POST(request: Request, context: { params: Promise<{ examId: string }> }) {
	try {
		const { examId } = await context.params;
		let clientHistory: ReviewClientHistory;
		try {
			const body = (await request.json()) as { clientHistory?: unknown } | null;
			if (
				body &&
				typeof body === "object" &&
				!Array.isArray(body) &&
				body.clientHistory &&
				typeof body.clientHistory === "object" &&
				!Array.isArray(body.clientHistory)
			) {
				clientHistory = body.clientHistory as ReviewClientHistory;
			}
		} catch {
			clientHistory = undefined;
		}
		const target = resolveExamReviewTarget(examId, { clientHistory });
		return NextResponse.json({ target }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "解析复习入口失败" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
