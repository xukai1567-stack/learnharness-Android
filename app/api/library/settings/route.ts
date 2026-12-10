import { NextResponse } from "next/server";
import { normalizeParserBaseUrl } from "@/src/core";
import {
	getLibraryManager,
	maskSecretToken,
	readLibraryParserSettings,
	readMineruAuth,
	writeLibraryParserSettings,
	writeMineruAuth,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
	const mgr = getLibraryManager();
	const settings = readLibraryParserSettings(mgr.rootDir);
	const auth = readMineruAuth();
	return NextResponse.json(
		{
			settings,
			providers: mgr.registry.list(),
			auth: {
				hasToken: Boolean(auth.token),
				tokenMask: maskSecretToken(auth.token),
				hasCustomToken: Boolean(auth.customToken),
				customTokenMask: maskSecretToken(auth.customToken),
				customBaseUrl: auth.customBaseUrl ?? "",
			},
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
		};
		const mgr = getLibraryManager();

		const settings = body.settings
			? await writeLibraryParserSettings(body.settings, mgr.rootDir)
			: readLibraryParserSettings(mgr.rootDir);

		if (body.token !== undefined || body.customToken !== undefined) {
			const currentAuth = readMineruAuth();
			const nextToken = body.token === undefined
				? currentAuth.token
				: body.token?.trim() || undefined;
			const nextCustomToken = body.customToken === undefined
				? currentAuth.customToken
				: body.customToken?.trim() || undefined;
			const boundCustomUrl = settings.customBaseUrl
				? normalizeParserBaseUrl(settings.customBaseUrl)
				: currentAuth.customBaseUrl;

			writeMineruAuth({
				token: nextToken,
				customToken: nextCustomToken,
				customBaseUrl: nextCustomToken ? boundCustomUrl : undefined,
			});
		}

		const updatedAuth = readMineruAuth();
		return NextResponse.json(
			{
				settings,
				providers: mgr.registry.list(),
				auth: {
					hasToken: Boolean(updatedAuth.token),
					tokenMask: maskSecretToken(updatedAuth.token),
					hasCustomToken: Boolean(updatedAuth.customToken),
					customTokenMask: maskSecretToken(updatedAuth.customToken),
					customBaseUrl: updatedAuth.customBaseUrl ?? "",
				},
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
