import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MAX_ANDROID_ATTACHMENT_FILES = 50;
export const MAX_ANDROID_CHUNK_BYTES = 16 * 1024 * 1024;
const STALE_UPLOAD_MS = 60 * 60 * 1000;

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

function resolveUniqueImportPath(dir: string, rawName: string): string {
	const safeName = sanitizeAttachmentFilename(rawName);
	const initial = path.join(dir, safeName);
	if (!fs.existsSync(initial)) return initial;
	const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
	const ext = path.extname(safeName);
	const stem = ext ? safeName.slice(0, -ext.length) : safeName;
	return path.join(dir, `${stem}-${stamp}-${Math.random().toString(36).slice(2, 6)}${ext}`);
}

function pruneStaleUploads(dir: string): void {
	try {
		const cutoff = Date.now() - STALE_UPLOAD_MS;
		for (const entry of fs.readdirSync(dir)) {
			if (!entry.startsWith(".upload-") || !entry.endsWith(".tmp")) continue;
			const full = path.join(dir, entry);
			try {
				if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
			} catch {}
		}
	} catch {}
}

export async function saveAndroidAttachmentChunk(
	opts: {
		uploadId: string;
		filename: string;
		chunkIndex: number;
		chunkTotal: number;
		chunk: Buffer;
	},
	home: string = os.homedir(),
): Promise<{ done: false; received: number } | { done: true; path: string }> {
	const { uploadId, filename, chunkIndex, chunkTotal, chunk } = opts;
	if (!/^[A-Za-z0-9_-]{8,64}$/.test(uploadId)) {
		throw new AndroidAttachmentError("Invalid upload id", 400);
	}
	if (!Number.isInteger(chunkTotal) || chunkTotal < 1 || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunkTotal) {
		throw new AndroidAttachmentError("Invalid chunk range", 400);
	}
	if (chunk.byteLength > MAX_ANDROID_CHUNK_BYTES) {
		throw new AndroidAttachmentError("Upload chunk exceeds 16 MB", 413);
	}
	const dir = androidImportsDir(home);
	fs.mkdirSync(dir, { recursive: true });
	if (chunkIndex === 0) pruneStaleUploads(dir);
	const tempPath = path.join(dir, `.upload-${uploadId}.tmp`);
	if (chunkIndex === 0) {
		fs.writeFileSync(tempPath, chunk);
	} else {
		if (!fs.existsSync(tempPath)) {
			throw new AndroidAttachmentError("Upload session expired; retry attaching the file", 409);
		}
		fs.appendFileSync(tempPath, chunk);
	}
	if (chunkIndex + 1 < chunkTotal) {
		return { done: false, received: chunkIndex + 1 };
	}
	const dest = resolveUniqueImportPath(dir, filename);
	fs.renameSync(tempPath, dest);
	return { done: true, path: dest };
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
	for (const file of files) {
		const dest = resolveUniqueImportPath(dir, file.name);
		const bytes = Buffer.from(await file.arrayBuffer());
		fs.writeFileSync(dest, bytes);
		paths.push(dest);
	}
	return paths;
}
