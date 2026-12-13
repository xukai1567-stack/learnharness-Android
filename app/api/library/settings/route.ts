import { NextResponse } from "next/server";
import { normalizeParserBaseUrl } from "@/src/core";
import {
	buildMineruTokenSummaries,
	createMineruTokenId,
	getLibraryManager,
	maskSecretToken,
	pruneMineruTokenStates,
	readLibraryParserSettings,
	readMineruAuth,
	resetMineruTokenState,
	writeLibraryParserSettings,
	writeMineruAuth,
	type MineruTokenEntry,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function buildAuthPayload(rootDir: string) {
	const auth = readMineruAuth();
	const tokenEntries = auth.tokens ?? (auth.token ? [{ id: "default", token: auth.token }] : []);
	const tokens = buildMineruTokenSummaries(tokenEntries, rootDir);
	return {
		hasToken: tokenEntries.length > 0,
		tokenMask: maskSecretToken(tokenEntries[0]?.token),
		tokens,
		hasCustomToken: Boolean(auth.customToken),
		customTokenMask: maskSecretToken(auth.customToken),
		customBaseUrl: auth.customBaseUrl ?? "",
	};
}

export async function GET() {
	const mgr = getLibraryManager();
	const settings = readLibraryParserSettings(mgr.rootDir);
	return NextResponse.json(
		{
			settings,
			providers: mgr.registry.list(),
			auth: buildAuthPayload(mgr.rootDir),
		},
		{ headers: NO_STORE },
	);
}

export async function PATCH(request: Request) {
	try {
		const body = (await request.json()) as {
			settings?: Record<string, unknown>;
			token?: string | null;
			customToken?: string | null;
			addTokens?: Array<{ label?: string; token: string }>;
			removeTokenId?: string;
			reorderTokenIds?: string[];
			updateTokenLabel?: { id: string; label: string };
			resetTokenId?: string;
			resetAllTokens?: boolean;
		};
		const mgr = getLibraryManager();

		const settings = body.settings
			? await writeLibraryParserSettings(body.settings, mgr.rootDir)
			: readLibraryParserSettings(mgr.rootDir);

		const currentAuth = readMineruAuth();
		let nextTokens: MineruTokenEntry[] = currentAuth.tokens ? [...currentAuth.tokens] : [];
		let authDirty = false;

		if (Array.isArray(body.addTokens)) {
			const existingSet = new Set(nextTokens.map(t => t.token));
			for (const item of body.addTokens) {
				const rawToken = typeof item?.token === "string" ? item.token.trim() : "";
				if (!rawToken) continue;
				if (!/^[!-~]{1,8192}$/.test(rawToken)) {
					throw new Error("Token 格式无效：只能包含可见 ASCII 字符，且不能有空格或换行");
				}
				if (existingSet.has(rawToken)) continue;
				existingSet.add(rawToken);
				const label = typeof item.label === "string" ? item.label.trim().slice(0, 64) : "";
				nextTokens.push({
					id: createMineruTokenId(),
					...(label ? { label } : {}),
					token: rawToken,
				});
				authDirty = true;
			}
		}

		if (typeof body.removeTokenId === "string" && body.removeTokenId.trim()) {
			const targetId = body.removeTokenId.trim();
			const filtered = nextTokens.filter(t => t.id !== targetId);
			if (filtered.length !== nextTokens.length) {
				nextTokens = filtered;
				authDirty = true;
			}
		}

		if (Array.isArray(body.reorderTokenIds) && body.reorderTokenIds.length > 0) {
			const byId = new Map(nextTokens.map(t => [t.id, t] as const));
			const reordered: MineruTokenEntry[] = [];
			for (const id of body.reorderTokenIds) {
				const item = byId.get(id);
				if (item) {
					reordered.push(item);
					byId.delete(id);
				}
			}
			for (const rest of byId.values()) reordered.push(rest);
			nextTokens = reordered;
			authDirty = true;
		}

		if (body.updateTokenLabel && typeof body.updateTokenLabel.id === "string") {
			const cleanLabel = typeof body.updateTokenLabel.label === "string"
				? body.updateTokenLabel.label.trim().slice(0, 64)
				: "";
			nextTokens = nextTokens.map((entry) => {
				if (entry.id !== body.updateTokenLabel!.id) return entry;
				return cleanLabel
					? { id: entry.id, label: cleanLabel, token: entry.token }
					: { id: entry.id, token: entry.token };
			});
			authDirty = true;
		}

		if (body.token !== undefined) {
			const clean = body.token?.trim() || "";
			if (!clean) {
				nextTokens = [];
			} else {
				if (!/^[!-~]{1,8192}$/.test(clean)) {
					throw new Error("Token 格式无效：只能包含可见 ASCII 字符");
				}
				const existing = nextTokens.find(t => t.token === clean);
				if (existing) {
					nextTokens = [existing, ...nextTokens.filter(t => t.id !== existing.id)];
				} else if (nextTokens.length <= 1) {
					nextTokens = [{
						id: createMineruTokenId(),
						label: nextTokens[0]?.label ?? "默认 Token",
						token: clean,
					}];
				} else {
					nextTokens = [{ id: createMineruTokenId(), label: "主 Token", token: clean }, ...nextTokens];
				}
			}
			authDirty = true;
		}

		if (authDirty || body.customToken !== undefined) {
			const nextCustomToken = body.customToken === undefined
				? currentAuth.customToken
				: body.customToken?.trim() || undefined;
			let boundCustomUrl: string | undefined;
			if (body.customToken !== undefined) {
				boundCustomUrl = nextCustomToken && settings.customBaseUrl
					? normalizeParserBaseUrl(settings.customBaseUrl)
					: undefined;
			} else {
				boundCustomUrl = currentAuth.customBaseUrl;
			}

			writeMineruAuth({
				tokens: nextTokens,
				token: nextTokens[0]?.token,
				customToken: nextCustomToken,
				customBaseUrl: nextCustomToken ? boundCustomUrl : undefined,
			});
			pruneMineruTokenStates(nextTokens.map(t => t.id), mgr.rootDir);
		}

		if (body.resetAllTokens) {
			resetMineruTokenState(undefined, mgr.rootDir);
		} else if (typeof body.resetTokenId === "string" && body.resetTokenId.trim()) {
			resetMineruTokenState(body.resetTokenId.trim(), mgr.rootDir);
		}

		return NextResponse.json(
			{
				settings,
				providers: mgr.registry.list(),
				auth: buildAuthPayload(mgr.rootDir),
			},
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to save library parser settings" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
