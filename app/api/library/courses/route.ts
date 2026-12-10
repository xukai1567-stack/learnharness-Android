import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	const mgr = getLibraryManager();
	return NextResponse.json({ courses: mgr.store.listCourses() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as { name?: string; description?: string; folderPath?: string };
		if (!body.name?.trim()) {
			return NextResponse.json({ error: "Course name is required" }, { status: 400 });
		}
		const mgr = getLibraryManager();
		const course = mgr.store.createCourse({
			name: body.name,
			description: body.description,
			folderPath: body.folderPath,
		});
		return NextResponse.json({ course }, { status: 201 });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to create course" },
			{ status: 400 },
		);
	}
}
