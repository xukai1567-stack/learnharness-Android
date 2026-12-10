import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MAX_ANDROID_ATTACHMENT_FILES = 20;
export const MAX_ANDROID_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export class AndroidAttachmentError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

export function sanitizeAttachmentFilename(raw: string): string {
	const base = path.basename(raw || "attachment")
		.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_")
		.trim();
	const cleaned = base.replace(/^\.+/, "") || "attachment";
	return cleaned.slice(0, 120);
}

export function androidImportsDir(home: string = os.homedir()): string {
	return path.join(home, "imports");
}

export async function saveAndroidAttachments(
	files: readonly File[],
	home: string = os.homedir(),
): Promise<string[]> {
	if (files.length === 0) throw new AndroidAttachmentError("No files provided", 400);
	if (files.length > MAX_ANDROID_ATTACHMENT_FILES) {
		throw new AndroidAttachmentError(`At most ${MAX_ANDROID_ATTACHMENT_FILES} files can be attached at once`, 400);
	}
	const dir = androidImportsDir(home);
	fs.mkdirSync(dir, { recursive: true });
	const paths: string[] = [];
	const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
	for (const file of files) {
		if (file.size > MAX_ANDROID_ATTACHMENT_BYTES) {
			throw new AndroidAttachmentError(`"${file.name}" exceeds the 25 MB limit`, 413);
		}
		const safeName = sanitizeAttachmentFilename(file.name);
		let dest = path.join(dir, safeName);
		if (fs.existsSync(dest)) {
			const ext = path.extname(safeName);
			const stem = ext ? safeName.slice(0, -ext.length) : safeName;
			dest = path.join(dir, `${stem}-${stamp}-${Math.random().toString(36).slice(2, 6)}${ext}`);
		}
		const bytes = Buffer.from(await file.arrayBuffer());
		if (bytes.byteLength > MAX_ANDROID_ATTACHMENT_BYTES) {
			throw new AndroidAttachmentError(`"${file.name}" exceeds the 25 MB limit`, 413);
		}
		fs.writeFileSync(dest, bytes);
		paths.push(dest);
	}
	return paths;
}
