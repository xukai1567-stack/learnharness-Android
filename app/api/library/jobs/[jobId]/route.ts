import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
	try {
		const { jobId } = await context.params;
		const body = (await request.json()) as { action?: "cancel" | "retry" };
		const mgr = getLibraryManager();
		if (body.action === "cancel") {
			const job = mgr.cancelJob(jobId);
			if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
			return NextResponse.json({ job });
		}
		if (body.action === "retry") {
			const job = mgr.retryJob(jobId);
			return NextResponse.json({ job });
		}
		return NextResponse.json({ error: "Invalid action (expected cancel or retry)" }, { status: 400 });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Job operation failed" },
			{ status: 400 },
		);
	}
}
