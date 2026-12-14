import { NextResponse } from "next/server";
import type { QdvlExportBundle } from "@/src/core";
import { exportQdvlBundle, importQdvlBundle } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function sanitizeFilenameSegment(raw: string): string {
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	return cleaned || "export";
}

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
		const courseId = url.searchParams.get("courseId")?.trim() || "";
		const examId = url.searchParams.get("examId")?.trim() || null;
		const downloadParam = url.searchParams.get("download")?.trim().toLowerCase();
		const isDownload = downloadParam === "1" || downloadParam === "true";

		if (!workspaceId && !courseId) {
			return NextResponse.json(
				{ error: "courseId or workspaceId query parameter is required" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const bundle = exportQdvlBundle({ workspaceId, courseId, examId });
		if (isDownload) {
			const safeCourseId = sanitizeFilenameSegment(bundle.courseId || courseId || workspaceId || "export");
			return new Response(JSON.stringify(bundle, null, 2), {
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Disposition": `attachment; filename="qdvl-${safeCourseId}.json"`,
					...NO_STORE,
				},
			});
		}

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
			overwriteCheckpoint?: boolean;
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
			overwriteCheckpoint: body.overwriteCheckpoint === true,
		});

		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to import QDVL bundle" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
