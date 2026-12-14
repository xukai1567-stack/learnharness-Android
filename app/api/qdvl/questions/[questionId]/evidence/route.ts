import { NextResponse } from "next/server";
import type { QdvlSourceLabel } from "@/src/core";
import {
	findQdvlEvidenceForQuestion,
	getQdvlStore,
	pinQdvlEvidence,
	unpinQdvlEvidence,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(
	request: Request,
	context: { params: Promise<{ questionId: string }> },
) {
	try {
		const { questionId } = await context.params;
		const url = new URL(request.url);
		let courseId = url.searchParams.get("courseId")?.trim() || "";

		if (!courseId) {
			const store = getQdvlStore();
			const q = store.getQuestion(questionId);
			if (!q) {
				return NextResponse.json({ error: "Question not found" }, { status: 404, headers: NO_STORE });
			}
			const ws = store.getWorkspace(q.workspaceId);
			courseId = ws?.courseId ?? "";
		}

		if (!courseId) {
			return NextResponse.json(
				{ error: "courseId is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = findQdvlEvidenceForQuestion(courseId, questionId);
		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to load evidence";
		const status = message.includes("not found") ? 404 : 500;
		return NextResponse.json({ error: message }, { status, headers: NO_STORE });
	}
}

export async function POST(
	request: Request,
	context: { params: Promise<{ questionId: string }> },
) {
	try {
		const { questionId } = await context.params;
		const body = (await request.json()) as {
			docId?: string;
			docSha256?: string;
			docTitle?: string;
			locatorKind?: "figure" | "page";
			figureRelPath?: string;
			pageNo?: number | null;
			caption?: string;
			sourceLabel?: QdvlSourceLabel;
		};

		const locatorKind = body.locatorKind === "page" ? "page" : "figure";
		const pageNo =
			body.pageNo === null || body.pageNo === undefined
				? null
				: Number.isFinite(Number(body.pageNo))
					? Math.round(Number(body.pageNo))
					: null;

		const link = pinQdvlEvidence({
			questionId,
			...(typeof body.docId === "string" ? { docId: body.docId } : {}),
			...(typeof body.docSha256 === "string" ? { docSha256: body.docSha256 } : {}),
			...(typeof body.docTitle === "string" ? { docTitle: body.docTitle } : {}),
			locatorKind,
			...(typeof body.figureRelPath === "string" ? { figureRelPath: body.figureRelPath } : {}),
			pageNo,
			...(typeof body.caption === "string" ? { caption: body.caption } : {}),
			...(body.sourceLabel ? { sourceLabel: body.sourceLabel } : {}),
		});

		return NextResponse.json({ link }, { status: 201, headers: NO_STORE });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to pin evidence";
		const status = message.includes("not found") ? 404 : 400;
		return NextResponse.json({ error: message }, { status, headers: NO_STORE });
	}
}

export async function DELETE(
	request: Request,
	context: { params: Promise<{ questionId: string }> },
) {
	try {
		const { questionId } = await context.params;
		const url = new URL(request.url);
		let linkId = url.searchParams.get("linkId")?.trim() || "";
		if (!linkId) {
			try {
				const body = (await request.json()) as { linkId?: string };
				linkId = typeof body.linkId === "string" ? body.linkId.trim() : "";
			} catch {
				// No JSON body provided.
			}
		}
		if (!linkId) {
			return NextResponse.json({ error: "linkId is required" }, { status: 400, headers: NO_STORE });
		}

		const deleted = unpinQdvlEvidence({ questionId, linkId });
		return NextResponse.json({ deleted }, { headers: NO_STORE });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to unpin evidence";
		const status = message.includes("not found") ? 404 : 400;
		return NextResponse.json({ error: message }, { status, headers: NO_STORE });
	}
}
