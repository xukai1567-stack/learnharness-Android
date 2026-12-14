import { NextResponse } from "next/server";
import {
	getLibraryManager,
	readWebDavSyncSettings,
	syncLibraryWithWebDav,
	WebdavBlockedError,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	try {
		const body = (await request.json().catch(() => ({}))) as {
			direction?: "both" | "push" | "pull";
		};
		const mgr = getLibraryManager();
		const report = await syncLibraryWithWebDav(mgr, { direction: body.direction ?? "both" });
		const settings = readWebDavSyncSettings(mgr.rootDir);
		return NextResponse.json({ ok: true, report, settings }, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		if (error instanceof WebdavBlockedError) {
			return NextResponse.json(
				{ error: error.message, code: error.code, mode: error.mode },
				{ status: error.statusCode, headers: { "Cache-Control": "no-store" } },
			);
		}
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "WebDAV 同步失败" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}
