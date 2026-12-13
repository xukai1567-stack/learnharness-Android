import { NextResponse } from "next/server";
import { getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	const mgr = getLibraryManager();
	return NextResponse.json({ courses: mgr.store.listCourses() }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			name?: string;
			description?: string;
			folderPath?: string;
			courses?: Array<{ name?: string; description?: string }>;
		};
		const mgr = getLibraryManager();

		if (Array.isArray(body.courses)) {
			const existingNames = new Set(
				mgr.store.listCourses().map((c) => c.name.trim().toLowerCase()),
			);
			const created = [];
			const skipped: Array<{ name: string; reason: string }> = [];

			for (const item of body.courses.slice(0, 60)) {
				const cleanName = typeof item?.name === "string" ? item.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
				if (!cleanName) continue;
				const key = cleanName.toLowerCase();
				if (existingNames.has(key)) {
					skipped.push({ name: cleanName, reason: "已存在" });
					continue;
				}
				const cleanDesc = typeof item?.description === "string" ? item.description.replace(/\s+/g, " ").trim().slice(0, 200) : undefined;
				const course = mgr.store.createCourse({
					name: cleanName,
					description: cleanDesc || undefined,
				});
				existingNames.add(key);
				created.push(course);
			}

			return NextResponse.json({ created, skipped }, { status: 201 });
		}

		if (!body.name?.trim()) {
			return NextResponse.json({ error: "Course name is required" }, { status: 400 });
		}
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
