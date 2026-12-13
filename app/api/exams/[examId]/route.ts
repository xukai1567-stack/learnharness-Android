import { NextResponse } from "next/server";
import { deleteExam, getLibraryManager, updateExam } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function PATCH(request: Request, context: { params: Promise<{ examId: string }> }) {
	try {
		const { examId } = await context.params;
		const body = (await request.json()) as {
			title?: string;
			date?: string;
			time?: string | null;
			courseId?: string | null;
			location?: string | null;
			notes?: string | null;
			reminderDays?: number;
		};

		let courseName: string | null | undefined = undefined;
		let resolvedCourseId = body.courseId;
		if (body.courseId !== undefined) {
			if (!body.courseId) {
				resolvedCourseId = null;
				courseName = null;
			} else {
				const course = getLibraryManager().store.getCourse(String(body.courseId));
				resolvedCourseId = course ? course.id : null;
				courseName = course ? course.name : null;
			}
		}

		const exam = updateExam(examId, {
			...(body.title !== undefined ? { title: String(body.title) } : {}),
			...(body.date !== undefined ? { date: String(body.date) } : {}),
			...(body.time !== undefined ? { time: body.time === null ? null : String(body.time) } : {}),
			...(resolvedCourseId !== undefined ? { courseId: resolvedCourseId } : {}),
			...(courseName !== undefined ? { courseName } : {}),
			...(body.location !== undefined ? { location: body.location === null ? null : String(body.location) } : {}),
			...(body.notes !== undefined ? { notes: body.notes === null ? null : String(body.notes) } : {}),
			...(body.reminderDays !== undefined ? { reminderDays: Number(body.reminderDays) } : {}),
		});

		if (!exam) return NextResponse.json({ error: "Exam not found" }, { status: 404, headers: NO_STORE });
		return NextResponse.json({ exam }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "更新考试失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}

export async function DELETE(_request: Request, context: { params: Promise<{ examId: string }> }) {
	const { examId } = await context.params;
	const ok = deleteExam(examId);
	if (!ok) return NextResponse.json({ error: "Exam not found" }, { status: 404, headers: NO_STORE });
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
