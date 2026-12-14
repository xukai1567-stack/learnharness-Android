import { NextResponse } from "next/server";
import { getPluginHost } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type?: unknown; text?: unknown } => Boolean(part && typeof part === "object"))
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => (part.text as string).trim())
		.filter(Boolean)
		.join("\n")
		.trim();
}

function extractLastAssistantText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const rec = msg as { role?: unknown; content?: unknown };
		if (rec.role !== "assistant") continue;
		const text = extractTextFromContent(rec.content);
		if (text) return text;
	}
	return "";
}

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const conversationId = url.searchParams.get("conversationId")?.trim() ?? "";
		if (!conversationId) {
			return NextResponse.json({ error: "Missing conversationId" }, { status: 400, headers: NO_STORE });
		}

		const host = await getPluginHost();
		const lp = host.list().find((p) => p.id === "learning-path");
		if (!lp || !lp.enabled || lp.status !== "active") {
			return NextResponse.json({ error: "Learning Paths plugin is not active" }, { status: 409, headers: NO_STORE });
		}

		const [getRes, progressRes, pathsRes] = await Promise.all([
			host.call("learning-path", "architect.get", { id: conversationId }).catch(() => null),
			host.call("learning-path", "architect.progress", { id: conversationId }).catch(() => null),
			host.call("learning-path", "paths.list", {}).catch(() => null),
		]);

		const conv = (getRes as { conversation?: Record<string, unknown> } | null)?.conversation ?? null;
		const prog = (progressRes as { progress?: Record<string, unknown> } | null)?.progress ?? null;
		const paths = (pathsRes as { paths?: Array<Record<string, unknown>> } | null)?.paths ?? [];

		const status = String(prog?.status ?? conv?.status ?? "unknown");
		const error = typeof (prog?.error ?? conv?.error) === "string" ? String(prog?.error ?? conv?.error) : undefined;
		const messageCount = typeof prog?.messageCount === "number"
			? prog.messageCount
			: Array.isArray(conv?.messages)
				? conv.messages.length
				: 0;
		const partialText = extractTextFromContent(
			(prog?.partial as { content?: unknown } | undefined)?.content
			?? (conv?.partial as { content?: unknown } | undefined)?.content,
		);
		const lastAssistantText = extractLastAssistantText(conv?.messages);

		const matchedPath = paths.find((p) => p?.architectChatId === conversationId);
		const savedPath = matchedPath && typeof matchedPath.id === "string"
			? {
				id: matchedPath.id,
				title: typeof matchedPath.title === "string" ? matchedPath.title : matchedPath.id,
				nodeCount: typeof matchedPath.nodeCount === "number" ? matchedPath.nodeCount : 0,
			}
			: null;

		return NextResponse.json(
			{
				status,
				...(error ? { error } : {}),
				messageCount,
				partialText,
				lastAssistantText,
				savedPath,
			},
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to inspect Learning Paths progress" },
			{ status: 500, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = (await request.json().catch(() => null)) as {
			conversationId?: string;
			action?: "abort" | "confirm_save";
		} | null;
		const conversationId = body?.conversationId?.trim() ?? "";
		const action = body?.action;
		if (!conversationId || (action !== "abort" && action !== "confirm_save")) {
			return NextResponse.json({ error: "Invalid request" }, { status: 400, headers: NO_STORE });
		}

		const host = await getPluginHost();
		if (action === "abort") {
			await host.call("learning-path", "architect.abort", { id: conversationId });
			return NextResponse.json({ ok: true }, { headers: NO_STORE });
		}

		const sendPromise = host.call("learning-path", "architect.send", {
			id: conversationId,
			text: "不需要再确认，请立刻调用 save_learning_path 工具生成并保存完整学习路径。",
			requestId: `lh-lp-confirm-${conversationId}-${Date.now()}`,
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
			return NextResponse.json({ error: raceResult.error }, { status: 500, headers: NO_STORE });
		}
		return NextResponse.json({ ok: true }, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to update Learning Paths generation" },
			{ status: 500, headers: NO_STORE },
		);
	}
}
