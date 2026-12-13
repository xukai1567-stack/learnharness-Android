import { NextResponse } from "next/server";
import type { DocumentParseOptions } from "@/src/core";
import { getLibraryManager, PrivacyConsentRequiredError, readLibraryParserSettings } from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request, context: { params: Promise<{ docId: string }> }) {
	try {
		const { docId } = await context.params;
		const body = (await request.json().catch(() => ({}))) as {
			options?: Partial<DocumentParseOptions>;
			userConsented?: boolean;
			forceReparse?: boolean;
		};
		const mgr = getLibraryManager();
		const defaults = readLibraryParserSettings(mgr.rootDir);
		const options: DocumentParseOptions = {
			provider: body.options?.provider ?? defaults.defaultProvider,
			modelVersion: body.options?.modelVersion ?? defaults.modelVersion,
			isOcr: body.options?.isOcr ?? defaults.isOcr,
			enableFormula: body.options?.enableFormula ?? defaults.enableFormula,
			enableTable: body.options?.enableTable ?? defaults.enableTable,
			language: body.options?.language ?? defaults.language,
			customBaseUrl: body.options?.customBaseUrl ?? defaults.customBaseUrl,
			customProtocol: body.options?.customProtocol ?? defaults.customProtocol,
			splitMaxPages: body.options?.splitMaxPages ?? defaults.splitMaxPages,
			splitConcurrency: body.options?.splitConcurrency ?? defaults.splitConcurrency,
		};

		const result = await mgr.enqueueParse({
			docId,
			options,
			userConsented: Boolean(body.userConsented),
			forceReparse: Boolean(body.forceReparse),
		});

		return NextResponse.json(result, { status: 202, headers: NO_STORE });
	} catch (error) {
		if (error instanceof PrivacyConsentRequiredError) {
			return NextResponse.json(
				{
					code: "privacy_consent_required",
					error: error.message,
					provider: error.provider,
					endpoint: error.endpoint,
					documentTitle: error.documentTitle,
				},
				{ status: 409, headers: NO_STORE },
			);
		}
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to start parse job" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
