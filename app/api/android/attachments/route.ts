import { NextResponse } from "next/server";
import { AndroidAttachmentError, saveAndroidAttachments } from "@/src/server";

export async function POST(request: Request) {
	try {
		const form = await request.formData();
		const files = form.getAll("files").filter((entry): entry is File => entry instanceof File);
		const paths = await saveAndroidAttachments(files);
		return NextResponse.json({ paths });
	} catch (error) {
		if (error instanceof AndroidAttachmentError) {
			return NextResponse.json({ error: error.message }, { status: error.status });
		}
		return NextResponse.json({ error: "Could not save attached files." }, { status: 500 });
	}
}
