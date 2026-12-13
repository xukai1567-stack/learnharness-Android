import { NextResponse } from "next/server";
import { createExam, getLibraryManager, readExams } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
	const exams = readExams();
	const courses = getLibraryManager().store.listCourses();
	return NextResponse.json({ exams, courses }, { headers: NO_STORE });
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			title?: string;
			date?: string;
			time?: string;
			courseId?: string | null;
			location?: string;
			notes?: string;
			reminderDays?: number;
		};

		const courseId = body.courseId ? String(body.courseId).trim() : null;
		const course = courseId ? getLibraryManager().store.getCourse(courseId) : null;

		const exam = createExam({
			title: String(body.title ?? ""),
			date: String(body.date ?? ""),
			...(body.time !== undefined ? { time: String(body.time) } : {}),
			courseId: course ? course.id : null,
			...(course ? { courseName: course.name } : {}),
			...(body.location !== undefined ? { location: String(body.location) } : {}),
			...(body.notes !== undefined ? { notes: String(body.notes) } : {}),
			...(body.reminderDays !== undefined ? { reminderDays: Number(body.reminderDays) } : {}),
		});

		return NextResponse.json({ exam }, { status: 201, headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "创建考试失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
