import { NextResponse } from "next/server";
import {
	keyValue,
	type AuthorizedVisualScope,
	retrieveVisualEvidence,
	searchWebReferenceImages,
} from "@/src/server";

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as {
			query?: string;
			selectedText?: string;
			currentPage?: number | null;
			chapter?: string;
			terms?: string[];
			scope?: AuthorizedVisualScope;
			maxResults?: number;
			includeWebFallback?: boolean;
		};

		const query = (body.query ?? "").trim();
		if (!query && !body.selectedText) {
			return NextResponse.json(
				{ textbook: [], web: [] },
				{ status: 200 },
			);
		}

		const textbook = await retrieveVisualEvidence({
			query,
			selectedText: body.selectedText,
			currentPage: body.currentPage,
			chapter: body.chapter,
			terms: body.terms,
			scope: body.scope,
			maxResults: body.maxResults ?? 2,
		});

		let web: Awaited<ReturnType<typeof searchWebReferenceImages>> = [];
		if (textbook.length === 0 && body.includeWebFallback) {
			const tavilyApiKey = keyValue("tavily");
			const braveApiKey = keyValue("brave");
			web = await searchWebReferenceImages({
				query,
				limit: Math.min(body.maxResults ?? 2, 2),
				tavilyApiKey,
				braveApiKey,
			});
		}

		return NextResponse.json({ textbook, web });
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Failed to retrieve visual evidence";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
