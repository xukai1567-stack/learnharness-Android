import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { rewriteLibraryMarkdownImages, type MergeReport } from "@/src/core";
import { getLibraryManager, resolveLibraryPath } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const url = new URL(request.url);
	const includeMarkdown = url.searchParams.get("includeMarkdown") === "1";

	const mgr = getLibraryManager();
	const document = mgr.store.getDocument(docId);
	if (!document) return NextResponse.json({ error: "Document not found" }, { status: 404, headers: NO_STORE });

	const chapters = mgr.store.listChapters(docId);
	const figures = mgr.store.listFigures(docId);
	const jobs = mgr.store.listJobs({ docId, limit: 20 });

	let markdown: string | null = null;
	if (includeMarkdown) {
		const raw = await mgr.readDocumentMarkdown(docId);
		if (raw !== null) {
			markdown = rewriteLibraryMarkdownImages(raw, docId);
		}
	}

	const originalAvailable = fs.existsSync(resolveLibraryPath(mgr.rootDir, document.originalRelPath));
	const isPdf = document.mimeType === "application/pdf" || document.originalFilename.toLowerCase().endsWith(".pdf");

	let mergeReport: MergeReport | null = null;
	if (document.parsedDirRelPath) {
		try {
			const reportAbs = path.join(resolveLibraryPath(mgr.rootDir, document.parsedDirRelPath), "merge_report.json");
			if (fs.existsSync(reportAbs)) {
				mergeReport = JSON.parse(fs.readFileSync(reportAbs, "utf8")) as MergeReport;
			}
		} catch {
			mergeReport = null;
		}
	}

	return NextResponse.json(
		{ document, chapters, figures, jobs, markdown, originalAvailable, isPdf, mergeReport },
		{ headers: NO_STORE },
	);
}

export async function PATCH(request: Request, context: { params: Promise<{ docId: string }> }) {
	try {
		const { docId } = await context.params;
		const body = (await request.json()) as { title?: string; courseId?: string | null; folder?: string };
		const mgr = getLibraryManager();
		const document = mgr.store.updateDocument(docId, body);
		if (!document) return NextResponse.json({ error: "Document not found" }, { status: 404, headers: NO_STORE });
		return NextResponse.json({ document }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to update document" },
			{ status: 400, headers: NO_STORE },
		);
	}
}

export async function DELETE(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const url = new URL(request.url);
	const rawScope = url.searchParams.get("scope");
	const scope: "local_only" | "all_devices" = rawScope === "all_devices" ? "all_devices" : "local_only";
	const mgr = getLibraryManager();
	const deleted = await mgr.deleteDocument(docId, { scope });
	if (!deleted) return NextResponse.json({ error: "Document not found" }, { status: 404, headers: NO_STORE });
	return NextResponse.json({ ok: true, scope }, { headers: NO_STORE });
}
