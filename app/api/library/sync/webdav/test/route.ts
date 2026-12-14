import { NextResponse } from "next/server";
import {
	getLibraryManager,
	readWebDavAuth,
	readWebDavSyncSettings,
	testWebDavConnection,
	WebdavBlockedError,
} from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	try {
		const body = (await request.json().catch(() => ({}))) as {
			baseUrl?: string;
			remotePath?: string;
			username?: string;
			password?: string;
		};
		const mgr = getLibraryManager();
		const saved = readWebDavSyncSettings(mgr.rootDir);
		const auth = readWebDavAuth();
		const result = await testWebDavConnection({
			baseUrl: body.baseUrl ?? saved.baseUrl,
			remotePath: body.remotePath ?? saved.remotePath,
			username: body.username ?? saved.username ?? auth.username ?? "",
			rootDir: mgr.rootDir,
			password: body.password || auth.password || "",
		});
		return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		if (error instanceof WebdavBlockedError) {
			return NextResponse.json(
				{ error: error.message, code: error.code, mode: error.mode },
				{ status: error.statusCode, headers: { "Cache-Control": "no-store" } },
			);
		}
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "WebDAV 连接测试失败" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}
