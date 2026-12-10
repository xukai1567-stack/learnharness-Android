import { NextResponse } from "next/server";
import {
	buildArchitectCurriculumBundle,
	findLinkedLearningPathNodes,
	getLibraryManager,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const url = new URL(request.url);
	const download = url.searchParams.get("download") === "1";
	const linksOnly = url.searchParams.get("linksOnly") === "1";
	const mgr = getLibraryManager();
	const doc = mgr.store.getDocument(docId);
	if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404 });

	if (linksOnly) {
		const links = findLinkedLearningPathNodes(doc, undefined, mgr.store.listChapters(docId));
		return NextResponse.json({ links }, { headers: { "Cache-Control": "no-store" } });
	}

	const bundle = buildArchitectCurriculumBundle(mgr, docId);
	if (download) {
		const encodedName = encodeURIComponent(`${doc.title}-learning-path-source.md`);
		return new Response(bundle, {
			status: 200,
			headers: {
				"Content-Type": "text/markdown; charset=utf-8",
				"Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
				"Cache-Control": "no-store",
			},
		});
	}

	const links = findLinkedLearningPathNodes(doc, undefined, mgr.store.listChapters(docId));
	return NextResponse.json({ links, bundle }, { headers: { "Cache-Control": "no-store" } });
}
