import { NextResponse } from "next/server";
import type { QdvlExportBundle } from "@/src/core";
import { exportQdvlBundle, importQdvlBundle } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
		const courseId = url.searchParams.get("courseId")?.trim() || "";
		const examId = url.searchParams.get("examId")?.trim() || null;

		if (!workspaceId && !courseId) {
			return NextResponse.json(
				{ error: "courseId or workspaceId query parameter is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const bundle = exportQdvlBundle({ workspaceId, courseId, examId });
		return NextResponse.json({ bundle }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to export QDVL bundle" },
			{ status: 400, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			workspaceId?: string;
			courseId?: string;
			examId?: string | null;
			bundle?: QdvlExportBundle;
		};

		const courseId = typeof body.courseId === "string" ? body.courseId.trim() : "";
		const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : undefined;
		if (!workspaceId && !courseId) {
			return NextResponse.json(
				{ error: "courseId or workspaceId is required" },
				{ status: 400, headers: NO_STORE },
			);
		}
		if (!body.bundle) {
			return NextResponse.json(
				{ error: "bundle payload is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = importQdvlBundle({
			workspaceId,
			courseId: courseId || body.bundle.courseId,
			examId: body.examId ? String(body.examId) : null,
			bundle: body.bundle,
		});

		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to import QDVL bundle" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
