import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
	computeDocumentCacheKey,
	inferLibraryMimeType,
	sanitizeFilename,
	type DocumentParseStatus,
	type LibraryDocument,
	type ParserProviderId,
} from "../../core/index.ts";
import { resolveLibraryPath } from "./disk.ts";
import { indexParsedDirectory } from "./indexer.ts";
import type { LibraryManager } from "./manager.ts";
import { safeExtractZip } from "./safe-zip.ts";

export interface LhDocBundleManifest {
	schemaVersion: 1;
	docId: string;
	title: string;
	originalFilename: string;
	mimeType: string;
	sha256: string;
	sizeBytes: number;
	courseSyncId?: string | null;
	courseName: string | null;
	folder: string;
	parseStatus: DocumentParseStatus;
	activeProvider: ParserProviderId | null;
	cacheKey: string | null;
	pageCount: number;
	hasOriginal: boolean;
	hasParsed: boolean;
	exportedAt: string;
}

export interface BundleImportResult {
	document: LibraryDocument;
	status: "imported" | "upgraded" | "skipped";
}

function buildZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name.replace(/\\/g, "/"), "utf8");
		const compressed = deflateRawSync(e.data);
		const crc = crc32(e.data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(e.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, compressed);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(compressed.length, 20);
		cd.writeUInt32LE(e.data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		cds.push(cd, nameBuf);
		offset += local.length + nameBuf.length + compressed.length;
	}
	const cdBuf = Buffer.concat(cds);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

async function collectFilesForZip(
	baseDirAbs: string,
	prefixInZip: string,
	out: Array<{ name: string; data: Buffer }>,
): Promise<void> {
	if (!fs.existsSync(baseDirAbs)) return;
	const entries = await fsp.readdir(baseDirAbs, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		const full = path.join(baseDirAbs, entry.name);
		const st = await fsp.lstat(full).catch(() => null);
		if (!st || st.isSymbolicLink()) continue;
		const relName = `${prefixInZip}/${entry.name}`;
		if (st.isDirectory()) {
			await collectFilesForZip(full, relName, out);
		} else if (st.isFile()) {
			const data = await fsp.readFile(full);
			out.push({ name: relName, data });
		}
	}
}

export async function exportDocumentBundle(
	mgr: LibraryManager,
	docId: string,
	outZipPath: string,
): Promise<{ zipPath: string; filename: string; sizeBytes: number }> {
	const doc = mgr.store.getDocument(docId);
	if (!doc) throw new Error(`Document not found: ${docId}`);

	const course = doc.courseId ? mgr.store.getCourse(doc.courseId) : null;
	const origAbs = resolveLibraryPath(mgr.rootDir, doc.originalRelPath);
	const hasOriginal = fs.existsSync(origAbs);
	const parsedAbs = doc.parsedDirRelPath ? resolveLibraryPath(mgr.rootDir, doc.parsedDirRelPath) : null;
	const hasParsed = Boolean(parsedAbs && fs.existsSync(parsedAbs));

	const manifest: LhDocBundleManifest = {
		schemaVersion: 1,
		docId: doc.id,
		title: doc.title,
		originalFilename: doc.originalFilename,
		mimeType: doc.mimeType,
		sha256: doc.sha256,
		sizeBytes: doc.sizeBytes,
		courseSyncId: course ? (course.syncId ?? course.id) : null,
		courseName: course?.name ?? null,
		folder: doc.folder,
		parseStatus: doc.parseStatus,
		activeProvider: doc.activeProvider,
		cacheKey: doc.cacheKey,
		pageCount: doc.pageCount,
		hasOriginal,
		hasParsed,
		exportedAt: new Date().toISOString(),
	};

	const entries: Array<{ name: string; data: Buffer }> = [
		{ name: "lhdoc-manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") },
	];

	if (hasOriginal) {
		const origData = await fsp.readFile(origAbs);
		entries.push({ name: `original/${sanitizeFilename(doc.originalFilename)}`, data: origData });
	}
	if (hasParsed && parsedAbs) {
		await collectFilesForZip(parsedAbs, "parsed", entries);
	}

	const zipBuf = buildZipBuffer(entries);
	await fsp.mkdir(path.dirname(outZipPath), { recursive: true });
	const tmp = `${outZipPath}.tmp-${process.pid}-${Date.now()}`;
	await fsp.writeFile(tmp, zipBuf);
	await fsp.rename(tmp, outZipPath);

	const base = sanitizeFilename(doc.title || doc.originalFilename).replace(/\.[^.]+$/, "") || doc.id;
	return { zipPath: outZipPath, filename: `${base}.lhdoc.zip`, sizeBytes: zipBuf.length };
}

export async function importDocumentBundle(
	mgr: LibraryManager,
	zipPath: string,
	opts?: { courseId?: string | null; ensureCourseByName?: boolean },
): Promise<BundleImportResult> {
	const extractDir = path.join(mgr.rootDir, "tmp", `lhdoc-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	await fsp.mkdir(extractDir, { recursive: true });
	try {
		await safeExtractZip(zipPath, extractDir);
		const manifestPath = path.join(extractDir, "lhdoc-manifest.json");
		if (!fs.existsSync(manifestPath)) {
			throw new Error("无效的 .lhdoc.zip 迁移包：缺少 lhdoc-manifest.json");
		}
		const raw = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as Partial<LhDocBundleManifest>;
		if (raw.schemaVersion !== 1 || typeof raw.sha256 !== "string" || !raw.sha256 || typeof raw.title !== "string" || typeof raw.originalFilename !== "string") {
			throw new Error("不支持的迁移包版本或元数据损坏");
		}
		const manifest = raw as LhDocBundleManifest;

		let targetCourseId: string | null = opts?.courseId ?? null;
		if (targetCourseId === null && opts?.ensureCourseByName) {
			const manifestCourseSyncId = typeof manifest.courseSyncId === "string" ? manifest.courseSyncId.trim() : "";
			if (manifestCourseSyncId) {
				const existingBySyncId = mgr.store.findCourseBySyncId(manifestCourseSyncId);
				targetCourseId = existingBySyncId
					? existingBySyncId.id
					: mgr.store.createCourse({
						id: manifestCourseSyncId,
						syncId: manifestCourseSyncId,
						name: manifest.courseName?.trim() || manifestCourseSyncId,
					}).id;
			} else if (manifest.courseName) {
				const existingCourse = mgr.store.listCourses().find((c) => c.name === manifest.courseName);
				targetCourseId = existingCourse
					? existingCourse.id
					: mgr.store.createCourse({ name: manifest.courseName }).id;
			}
		}

		// Re-importing a book manually or from a valid bundle clears any prior exclusion/deletion state.
		mgr.store.clearDocLocallyExcluded?.(manifest.sha256);
		mgr.store.clearDocDeletedTombstone?.(manifest.sha256);

		const extractedOrigDir = path.join(extractDir, "original");
		const extractedParsedDir = path.join(extractDir, "parsed");
		const hasExtractedParsed = fs.existsSync(extractedParsedDir);

		const existing = mgr.store.findDocumentBySha256(manifest.sha256);
		if (existing) {
			if (existing.parseStatus === "parsed") {
				return { document: existing, status: "skipped" };
			}
			if (hasExtractedParsed) {
				const parsedRel = `parsed/${existing.id}/bundle-${Date.now()}`;
				const parsedAbs = resolveLibraryPath(mgr.rootDir, parsedRel);
				await fsp.mkdir(parsedAbs, { recursive: true });
				await fsp.cp(extractedParsedDir, parsedAbs, { recursive: true });
				const indexed = await indexParsedDirectory({ libraryRoot: mgr.rootDir, docId: existing.id, parsedDirAbs: parsedAbs });
				const provider: ParserProviderId = manifest.activeProvider ?? "mineru-zip";
				mgr.store.replaceDocumentIndex(existing.id, {
					provider,
					cacheKey: manifest.cacheKey ?? computeDocumentCacheKey(existing.sha256, { provider }),
					parsedDirRelPath: parsedRel,
					...indexed,
				});
				return { document: mgr.store.getDocument(existing.id)!, status: "upgraded" };
			}
			return { document: existing, status: "skipped" };
		}

		const safeOrigName = sanitizeFilename(manifest.originalFilename);
		const newDocId = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const origRel = `originals/${newDocId}/${safeOrigName}`;
		const origAbs = resolveLibraryPath(mgr.rootDir, origRel);

		if (fs.existsSync(extractedOrigDir)) {
			const files = await fsp.readdir(extractedOrigDir, { withFileTypes: true });
			const first = files.find((f) => f.isFile());
			if (first) {
				await fsp.mkdir(path.dirname(origAbs), { recursive: true });
				await fsp.copyFile(path.join(extractedOrigDir, first.name), origAbs);
			}
		}

		const created = mgr.store.createDocument({
			id: newDocId,
			courseId: targetCourseId,
			folder: manifest.folder || "",
			title: manifest.title,
			originalFilename: safeOrigName,
			mimeType: manifest.mimeType || inferLibraryMimeType(safeOrigName),
			sizeBytes: manifest.sizeBytes || 0,
			sha256: manifest.sha256,
			originalRelPath: origRel,
			sourceMeta: {
				origin: "zip-import",
				importedFromZip: path.basename(zipPath),
				logicalUri: `lh-doc://${newDocId}`,
				...(manifest.docId ? { originalDocId: manifest.docId } : {}),
			},
		});

		if (hasExtractedParsed) {
			const parsedRel = `parsed/${created.id}/bundle-${Date.now()}`;
			const parsedAbs = resolveLibraryPath(mgr.rootDir, parsedRel);
			await fsp.mkdir(parsedAbs, { recursive: true });
			await fsp.cp(extractedParsedDir, parsedAbs, { recursive: true });
			const indexed = await indexParsedDirectory({ libraryRoot: mgr.rootDir, docId: created.id, parsedDirAbs: parsedAbs });
			const provider: ParserProviderId = manifest.activeProvider ?? "mineru-zip";
			mgr.store.replaceDocumentIndex(created.id, {
				provider,
				cacheKey: manifest.cacheKey ?? computeDocumentCacheKey(created.sha256, { provider }),
				parsedDirRelPath: parsedRel,
				...indexed,
			});
		}

		return { document: mgr.store.getDocument(created.id)!, status: "imported" };
	} finally {
		await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
	}
}
