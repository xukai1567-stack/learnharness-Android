import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PATCH(request: Request, context: { params: Promise<{ courseId: string }> }) {
	try {
		const { courseId } = await context.params;
		const body = (await request.json()) as { name?: string; description?: string; folderPath?: string };
		const mgr = getLibraryManager();
		const course = mgr.store.updateCourse(courseId, body);
		if (!course) return NextResponse.json({ error: "Course not found" }, { status: 404 });
		return NextResponse.json({ course });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to update course" },
			{ status: 400 },
		);
	}
}

export async function DELETE(_request: Request, context: { params: Promise<{ courseId: string }> }) {
	const { courseId } = await context.params;
	const mgr = getLibraryManager();
	const deleted = mgr.store.deleteCourse(courseId);
	if (!deleted) return NextResponse.json({ error: "Course not found" }, { status: 404 });
	return NextResponse.json({ ok: true });
}
