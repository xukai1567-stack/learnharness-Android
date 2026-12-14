import { NextResponse } from "next/server";
import {
	deleteAndroidShareBatch,
	DiskSpaceError,
	importSharedPdfsToLibrary,
	readAndroidShareBatch,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(
	_request: Request,
	context: { params: Promise<{ shareId: string }> },
) {
	const { shareId } = await context.params;
	const batch = readAndroidShareBatch(shareId);
	if (!batch) {
		return NextResponse.json(
			{ error: "Share batch not found" },
			{ status: 404, headers: NO_STORE },
		);
	}
	return NextResponse.json({ batch }, { headers: NO_STORE });
}

export async function POST(
	request: Request,
	context: { params: Promise<{ shareId: string }> },
) {
	try {
		const { shareId } = await context.params;
		const batch = readAndroidShareBatch(shareId);
		if (!batch) {
			return NextResponse.json(
				{ error: "Share batch not found" },
				{ status: 404, headers: NO_STORE },
			);
		}

		const body = (await request.json().catch(() => ({}))) as {
			action?: string;
			courseId?: string | null;
			startParse?: boolean;
		};

		if (body.action !== "import_library") {
			return NextResponse.json(
				{ error: "Unsupported share action" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const result = await importSharedPdfsToLibrary(shareId, {
			courseId: body.courseId ?? null,
			startParse: Boolean(body.startParse),
		});

		return NextResponse.json(result, { status: 201, headers: NO_STORE });
	} catch (error) {
		const status = error instanceof DiskSpaceError ? 507 : 400;
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to import shared files" },
			{ status, headers: NO_STORE },
		);
	}
}

export async function DELETE(
	_request: Request,
	context: { params: Promise<{ shareId: string }> },
) {
	const { shareId } = await context.params;
	deleteAndroidShareBatch(shareId);
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
