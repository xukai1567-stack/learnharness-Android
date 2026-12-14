import { NextResponse } from "next/server";
import type { QdvlErrorTag } from "@/src/core";
import { submitQdvlAttempt } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			eventId?: string;
			workspaceId?: string;
			questionId?: string;
			choiceIds?: string[];
			hintLevel?: number;
			errorTag?: QdvlErrorTag;
			confidence?: "sure" | "unsure" | "guess";
			activeMs?: number;
			createdAt?: string;
		};

		const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
		const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
		if (!eventId || !questionId) {
			return NextResponse.json(
				{ error: "eventId and questionId are required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = submitQdvlAttempt({
			eventId,
			questionId,
			...(typeof body.workspaceId === "string" && body.workspaceId.trim()
				? { workspaceId: body.workspaceId.trim() }
				: {}),
			choiceIds: Array.isArray(body.choiceIds) ? body.choiceIds.map(String) : [],
			...(body.hintLevel !== undefined ? { hintLevel: Number(body.hintLevel) } : {}),
			...(body.errorTag ? { errorTag: body.errorTag } : {}),
			...(body.confidence ? { confidence: body.confidence } : {}),
			...(body.activeMs !== undefined ? { activeMs: Number(body.activeMs) } : {}),
			...(typeof body.createdAt === "string" ? { createdAt: body.createdAt } : {}),
		});

		return NextResponse.json(result, {
			status: result.deduplicated ? 200 : 201,
			headers: NO_STORE,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to submit attempt";
		const status = message.includes("not found") ? 404 : 400;
		return NextResponse.json({ error: message }, { status, headers: NO_STORE });
	}
}
