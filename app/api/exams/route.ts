import { NextResponse } from "next/server";
import { examDedupKey } from "@/src/core";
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
			exams?: Array<{
				title?: string;
				date?: string;
				time?: string;
				courseId?: string | null;
				location?: string;
				notes?: string;
				reminderDays?: number;
			}>;
		};

		if (Array.isArray(body.exams)) {
			const existingKeys = new Set(
				readExams().map((e) => examDedupKey(e.title, e.date, e.time)),
			);
			const created = [];
			const skipped: Array<{ title: string; date: string; reason: string }> = [];
			const store = getLibraryManager().store;

			for (const item of body.exams.slice(0, 60)) {
				const title = typeof item?.title === "string" ? item.title.replace(/\s+/g, " ").trim() : "";
				const date = typeof item?.date === "string" ? item.date.trim() : "";
				if (!title || !date) continue;
				const time = typeof item?.time === "string" ? item.time.trim() : undefined;
				const key = examDedupKey(title, date, time);
				if (existingKeys.has(key)) {
					skipped.push({ title, date, reason: "已存在" });
					continue;
				}
				const cid = item.courseId ? String(item.courseId).trim() : null;
				const course = cid ? store.getCourse(cid) : null;
				const exam = createExam({
					title,
					date,
					...(item.time ? { time: String(item.time) } : {}),
					courseId: course ? course.id : null,
					...(course ? { courseName: course.name } : {}),
					...(item.location ? { location: String(item.location) } : {}),
					...(item.notes ? { notes: String(item.notes) } : {}),
					...(item.reminderDays !== undefined ? { reminderDays: Number(item.reminderDays) } : {}),
				});
				existingKeys.add(key);
				created.push(exam);
			}

			return NextResponse.json({ created, skipped }, { status: 201, headers: NO_STORE });
		}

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
