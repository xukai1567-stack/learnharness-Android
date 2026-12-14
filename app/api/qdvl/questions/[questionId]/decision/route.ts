import { NextResponse } from "next/server";
import type { QdvlDecision } from "@/src/core";
import { upsertQdvlDecision } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const VALID_POLICIES = new Set<QdvlDecision["policy"]>([
	"school_key",
	"personal_review",
	"custom",
	"practice_only",
]);

export async function POST(
	request: Request,
	context: { params: Promise<{ questionId: string }> },
) {
	try {
		const { questionId } = await context.params;
		const body = (await request.json()) as {
			policy?: string;
			claimId?: string | null;
			optionIds?: string[];
			rationale?: string;
		};

		const policy = String(body.policy ?? "") as QdvlDecision["policy"];
		if (!VALID_POLICIES.has(policy)) {
			return NextResponse.json(
				{ error: "Invalid decision policy" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = upsertQdvlDecision(questionId, {
			policy,
			...(body.claimId !== undefined ? { claimId: body.claimId ? String(body.claimId) : null } : {}),
			...(Array.isArray(body.optionIds) ? { optionIds: body.optionIds.map(String) } : {}),
			...(typeof body.rationale === "string" ? { rationale: body.rationale } : {}),
		});

		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to update decision";
		const status = message.includes("not found") ? 404 : 400;
		return NextResponse.json({ error: message }, { status, headers: NO_STORE });
	}
}
