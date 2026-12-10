import { NextResponse } from "next/server";
import { AndroidAttachmentError, saveAndroidAttachmentChunk, saveAndroidAttachments } from "@/src/server";

export async function POST(request: Request) {
	try {
		const uploadId = request.headers.get("x-lh-upload-id");
		if (uploadId) {
			const rawName = request.headers.get("x-lh-file-name") || "attachment";
			let filename = rawName;
			try { filename = decodeURIComponent(rawName); } catch {}
			const chunkIndex = Number(request.headers.get("x-lh-chunk-index"));
			const chunkTotal = Number(request.headers.get("x-lh-chunk-total"));
			const chunk = Buffer.from(await request.arrayBuffer());
			const result = await saveAndroidAttachmentChunk({
				uploadId,
				filename,
				chunkIndex,
				chunkTotal,
				chunk,
			});
			return NextResponse.json(result);
		}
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
