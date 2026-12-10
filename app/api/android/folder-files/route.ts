import { NextResponse } from "next/server";
import { AndroidAttachmentError, readAndroidWorkspaceFolderFiles } from "@/src/server";

export async function POST(request: Request) {
	try {
		const body = await request.json() as { dirPath?: unknown };
		if (typeof body?.dirPath !== "string" || !body.dirPath.trim()) {
			return NextResponse.json({ error: "Missing dirPath" }, { status: 400 });
		}
		const files = readAndroidWorkspaceFolderFiles(body.dirPath);
		return NextResponse.json({ files });
	} catch (error) {
		if (error instanceof AndroidAttachmentError) {
			return NextResponse.json({ error: error.message }, { status: error.status });
		}
		return NextResponse.json({ error: "Could not read imported folder." }, { status: 500 });
	}
}
