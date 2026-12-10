import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NextResponse } from "next/server";
import { sanitizeFilename, type DocumentParseStatus } from "@/src/core";
import { DiskSpaceError, getLibraryManager } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function isAllowedStagingPath(filePath: string): boolean {
	const resolved = path.resolve(filePath);
	const home = process.env.HOME ? path.resolve(process.env.HOME) : null;
	if (!home) return false;
	const allowedRoots = [
		path.join(home, "imports"),
		path.join(home, "workspace"),
	];
	return allowedRoots.some(root => resolved === root || resolved.startsWith(root + path.sep));
}

export async function GET(request: Request) {
	const url = new URL(request.url);
	const courseIdParam = url.searchParams.get("courseId");
	const courseId = courseIdParam === null
		? undefined
		: courseIdParam === "__unfiled__"
			? null
			: courseIdParam;
	const folder = url.searchParams.get("folder") ?? undefined;
	const status = (url.searchParams.get("status") ?? undefined) as DocumentParseStatus | undefined;
	const query = url.searchParams.get("q") ?? undefined;

	const mgr = getLibraryManager();
	let documents = mgr.store.listDocuments({ courseId, folder, status, query });
	if (documents.length === 0 && courseId === undefined && !folder && !status && !query) {
		const recovered = await mgr.reconcileOrphanedDocumentsFromDisk();
		if (recovered > 0) {
			documents = mgr.store.listDocuments({ courseId, folder, status, query });
		}
	}
	return NextResponse.json(
		{
			courses: mgr.store.listCourses(),
			documents,
			jobs: mgr.store.listJobs({ limit: 80 }),
		},
		{ headers: NO_STORE },
	);
}

export async function POST(request: Request) {
	const mgr = getLibraryManager();
	const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

	try {
		// Mode A: JSON import from already-staged Android chunked attachments or SAF workspace folder.
		if (contentType.includes("application/json")) {
			const body = (await request.json()) as {
				paths?: Array<string | { path: string; relativePath?: string }>;
				directory?: string;
				courseId?: string | null;
				folder?: string;
				origin?: "upload" | "folder" | "workspace" | "zip-import";
				autoParseZip?: boolean;
			};

			const entries: Array<{ path: string; relativePath?: string }> = [];
			if (body.directory && isAllowedStagingPath(body.directory) && fs.existsSync(body.directory)) {
				const rootDir = path.resolve(body.directory);
				const rootName = path.basename(rootDir);
				const walk = (dir: string) => {
					for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
						if (item.isSymbolicLink() || item.name.startsWith(".")) continue;
						const full = path.join(dir, item.name);
						if (item.isDirectory()) walk(full);
						else if (item.isFile()) {
							const rel = path.relative(rootDir, full).split(path.sep).join("/");
							entries.push({ path: full, relativePath: `${rootName}/${rel}` });
						}
					}
				};
				if (fs.statSync(rootDir).isDirectory()) walk(rootDir);
			}
			if (Array.isArray(body.paths)) {
				for (const p of body.paths) {
					if (typeof p === "string") entries.push({ path: p });
					else if (p && typeof p.path === "string") entries.push(p);
				}
			}
			if (entries.length === 0) {
				return NextResponse.json({ error: "No file paths provided" }, { status: 400, headers: NO_STORE });
			}
			const imported = [];
			for (const entry of entries) {
				const rawPath = entry.path;
				const relPath = entry.relativePath;
				if (!rawPath || !isAllowedStagingPath(rawPath) || !fs.existsSync(rawPath)) {
					continue;
				}
				const st = await fsp.stat(rawPath);
				if (!st.isFile()) continue;
				const isZip = rawPath.toLowerCase().endsWith(".zip");
				const subFolder = relPath && relPath.includes("/")
					? [body.folder, path.dirname(relPath)].filter(Boolean).join("/")
					: body.folder;
				const { document } = await mgr.importFileFromPath({
					sourcePath: rawPath,
					courseId: body.courseId ?? null,
					folder: subFolder,
					sourceMeta: {
						origin: isZip ? "zip-import" : (body.origin ?? "folder"),
						relativeSourcePath: relPath,
						importedFromZip: isZip ? path.basename(rawPath) : undefined,
					},
				});
				if (isZip && body.autoParseZip !== false) {
					await mgr.enqueueParse({
						docId: document.id,
						options: { provider: "mineru-zip" },
						userConsented: false,
					});
				}
				imported.push(document);
			}
			return NextResponse.json({ documents: imported }, { status: 201, headers: NO_STORE });
		}

		// Mode B: Multipart form upload (supports single/multi files + webkitdirectory relative paths).
		const formData = await request.formData();
		const courseIdRaw = formData.get("courseId");
		const courseId = typeof courseIdRaw === "string" && courseIdRaw.trim() && courseIdRaw !== "__unfiled__"
			? courseIdRaw.trim()
			: null;
		const baseFolder = typeof formData.get("folder") === "string" ? String(formData.get("folder")) : "";
		const autoParseZip = formData.get("autoParseZip") !== "false";

		const files = formData.getAll("files").filter((v): v is File => v instanceof File);
		const single = formData.get("file");
		if (single instanceof File) files.push(single);
		if (files.length === 0) {
			return NextResponse.json({ error: "No files uploaded" }, { status: 400, headers: NO_STORE });
		}

		const relPaths = formData.getAll("relativePaths").map(v => (typeof v === "string" ? v : ""));
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-lib-upload-"));
		const imported = [];

		try {
			for (let i = 0; i < files.length; i++) {
				const file = files[i]!;
				const safeName = sanitizeFilename(file.name || `upload-${i}.pdf`);
				const tmpFile = path.join(tmpDir, `${i}-${safeName}`);
				const webStream = file.stream();
				await pipeline(
					Readable.fromWeb(webStream as unknown as import("node:stream/web").ReadableStream),
					fs.createWriteStream(tmpFile),
				);
				const relPath = relPaths[i] || "";
				const subFolder = relPath.includes("/")
					? [baseFolder, path.dirname(relPath)].filter(Boolean).join("/")
					: baseFolder;
				const isZip = safeName.toLowerCase().endsWith(".zip");
				const { document } = await mgr.importFileFromPath({
					sourcePath: tmpFile,
					originalFilename: safeName,
					courseId,
					folder: subFolder,
					sourceMeta: {
						origin: isZip ? "zip-import" : (relPath ? "folder" : "upload"),
						relativeSourcePath: relPath || undefined,
						importedFromZip: isZip ? safeName : undefined,
					},
				});
				if (isZip && autoParseZip) {
					await mgr.enqueueParse({
						docId: document.id,
						options: { provider: "mineru-zip" },
						userConsented: false,
					});
				}
				imported.push(document);
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}

		return NextResponse.json({ documents: imported }, { status: 201, headers: NO_STORE });
	} catch (error) {
		const status = error instanceof DiskSpaceError ? 507 : 400;
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to import documents" },
			{ status, headers: NO_STORE },
		);
	}
}

export async function PATCH(request: Request) {
	try {
		const body = (await request.json()) as {
			docIds?: unknown;
			courseId?: string | null;
			newCourseName?: string;
			folder?: string;
		};
		if (!Array.isArray(body.docIds) || body.docIds.length === 0) {
			return NextResponse.json({ error: "请先选择需要分类的资料" }, { status: 400, headers: NO_STORE });
		}
		const docIds = body.docIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
		if (docIds.length === 0) {
			return NextResponse.json({ error: "资料 ID 无效" }, { status: 400, headers: NO_STORE });
		}

		const mgr = getLibraryManager();
		let targetCourseId: string | null | undefined = undefined;
		let createdCourse = undefined;

		if (typeof body.newCourseName === "string" && body.newCourseName.trim()) {
			const cleanName = body.newCourseName.trim();
			const existing = mgr.store.listCourses().find(
				c => c.name.toLowerCase() === cleanName.toLowerCase(),
			);
			const course = existing ?? mgr.store.createCourse({ name: cleanName });
			if (!existing) createdCourse = course;
			targetCourseId = course.id;
		} else if (body.courseId !== undefined) {
			targetCourseId = body.courseId === null || body.courseId === "__unfiled__" || body.courseId === ""
				? null
				: String(body.courseId);
		}

		const updated = mgr.store.batchClassifyDocuments(docIds, {
			...(targetCourseId !== undefined ? { courseId: targetCourseId } : {}),
			...(body.folder !== undefined ? { folder: String(body.folder) } : {}),
		});

		return NextResponse.json(
			{
				updatedCount: updated.length,
				documents: updated,
				...(createdCourse ? { course: createdCourse } : {}),
				courses: mgr.store.listCourses(),
			},
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "批量分类失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
