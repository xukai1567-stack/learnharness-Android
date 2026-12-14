import { NextResponse } from "next/server";
import {
	keyValue,
	readCachedWebImage,
	searchWebReferenceImages,
} from "@/src/server";

export async function GET(req: Request) {
	const url = new URL(req.url);
	const id = url.searchParams.get("id") ?? "";
	if (!id) {
		return NextResponse.json({ error: "Missing id" }, { status: 400 });
	}
	const cached = await readCachedWebImage(id);
	if (!cached) {
		return NextResponse.json({ error: "Not found" }, { status: 404 });
	}
	return new Response(new Uint8Array(cached.buffer), {
		status: 200,
		headers: {
			"Content-Type": cached.mimeType,
			"Cache-Control": "public, max-age=86400",
		},
	});
}

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as { query?: string; limit?: number };
		const query = (body.query ?? "").trim();
		if (!query) {
			return NextResponse.json({ items: [] });
		}
		const tavilyApiKey = keyValue("tavily");
		const braveApiKey = keyValue("brave");
		const items = await searchWebReferenceImages({
			query,
			limit: body.limit ?? 2,
			tavilyApiKey,
			braveApiKey,
		});
		return NextResponse.json({ items });
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Web image search failed";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
