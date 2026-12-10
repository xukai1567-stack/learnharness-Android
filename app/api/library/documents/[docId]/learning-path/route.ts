import { NextResponse } from "next/server";
import {
	buildArchitectCurriculumBundle,
	findLinkedLearningPathNodes,
	getLibraryManager,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const download = new URL(request.url).searchParams.get("download") === "1";
	const mgr = getLibraryManager();
	const doc = mgr.store.getDocument(docId);
	if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404 });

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

	const links = findLinkedLearningPathNodes(doc);
	return NextResponse.json({ links, bundle }, { headers: { "Cache-Control": "no-store" } });
}
