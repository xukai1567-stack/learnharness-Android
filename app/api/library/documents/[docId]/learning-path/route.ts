import { NextResponse } from "next/server";
import {
	buildArchitectAutoPlanPrompt,
	buildArchitectCurriculumBundle,
	findLinkedLearningPathNodes,
	getLibraryManager,
	getPluginHost,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request, context: { params: Promise<{ docId: string }> }) {
	const { docId } = await context.params;
	const url = new URL(request.url);
	const download = url.searchParams.get("download") === "1";
	const linksOnly = url.searchParams.get("linksOnly") === "1";
	const mgr = getLibraryManager();
	const doc = mgr.store.getDocument(docId);
	if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404, headers: NO_STORE });

	if (linksOnly) {
		const links = findLinkedLearningPathNodes(doc, undefined, mgr.store.listChapters(docId));
		return NextResponse.json({ links }, { headers: NO_STORE });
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
	return NextResponse.json({ links, bundle }, { headers: NO_STORE });
}

export async function POST(_request: Request, context: { params: Promise<{ docId: string }> }) {
	try {
		const { docId } = await context.params;
		const mgr = getLibraryManager();
		const doc = mgr.store.getDocument(docId);
		if (!doc) return NextResponse.json({ error: "Document not found" }, { status: 404, headers: NO_STORE });

		const host = await getPluginHost();
		const lp = host.list().find((p) => p.id === "learning-path");
		if (!lp || !lp.enabled || lp.status !== "active") {
			return NextResponse.json(
				{
					code: "plugin_unavailable",
					error: "请先在「设置 → 插件」中安装并启用 Learning Paths 插件。",
				},
				{ status: 409, headers: NO_STORE },
			);
		}

		const bundle = buildArchitectCurriculumBundle(mgr, docId);
		const saved = (await host.call("learning-path", "sources.save", {
			name: `${doc.title} (${doc.id}).md`,
			markdown: bundle,
		})) as { reference?: { sourceId?: string; name?: string }; deduplicated?: boolean } | null;

		const sourceId = saved?.reference?.sourceId ?? "";
		const sourceName = saved?.reference?.name ?? `${doc.title} (${doc.id}).md`;

		let started = false;
		let conversationId = "";
		let architectError: string | undefined;
		try {
			const now = Date.now();
			const created = (await host.call("learning-path", "architect.create", {
				requestId: `lh-lp-create-${doc.id}-${now}`,
			})) as { conversation?: { id?: string } } | null;
			conversationId = created?.conversation?.id ?? "";
			if (conversationId) {
				const prompt = buildArchitectAutoPlanPrompt(doc, sourceId, sourceName);
				const sendPromise = host.call("learning-path", "architect.send", {
					id: conversationId,
					text: prompt,
					requestId: `lh-lp-send-${doc.id}-${now}`,
				});
				sendPromise.catch(() => {});
				const raceResult = await Promise.race([
					sendPromise.then(() => ({ settled: true as const })).catch((err: unknown) => ({
						settled: true as const,
						error: err instanceof Error ? err.message : String(err),
					})),
					new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 2500)),
				]);
				if (raceResult.settled && "error" in raceResult) {
					architectError = raceResult.error;
				} else {
					started = true;
				}
			}
		} catch (err) {
			architectError = err instanceof Error ? err.message : String(err);
		}

		const qs = new URLSearchParams({
			docId: doc.id,
			docTitle: doc.title,
			...(sourceId ? { sourceId } : {}),
			sourceName,
			...(started ? { started: "1" } : {}),
			...(conversationId ? { conversationId } : {}),
			...(!started && architectError ? { architectError } : {}),
		});

		return NextResponse.json(
			{
				ok: true,
				sourceId,
				sourceName,
				deduplicated: Boolean(saved?.deduplicated),
				started,
				...(conversationId ? { conversationId } : {}),
				...(architectError ? { architectError } : {}),
				pluginUrl: `/plugins/learning-path/paths?${qs.toString()}`,
			},
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to send bundle to Learning Paths" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
