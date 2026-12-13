import { NextResponse } from "next/server";
import {
	getLibraryManager,
	readWebDavAuth,
	readWebDavSyncSettings,
	writeWebDavAuth,
	writeWebDavSyncSettings,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
	const mgr = getLibraryManager();
	const settings = readWebDavSyncSettings(mgr.rootDir);
	const auth = readWebDavAuth();
	return NextResponse.json(
		{ settings, hasPassword: Boolean(auth.password) },
		{ headers: NO_STORE },
	);
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			baseUrl?: string;
			remotePath?: string;
			username?: string;
			password?: string;
			clearPassword?: boolean;
		};
		const mgr = getLibraryManager();
		const settings = await writeWebDavSyncSettings(
			{
				baseUrl: body.baseUrl,
				remotePath: body.remotePath,
				username: body.username,
			},
			mgr.rootDir,
		);

		const existingAuth = readWebDavAuth();
		if (body.clearPassword) {
			writeWebDavAuth(undefined);
		} else if (typeof body.password === "string" && body.password.length > 0) {
			writeWebDavAuth({ username: settings.username, password: body.password });
		} else if (existingAuth.password && body.username !== undefined) {
			writeWebDavAuth({ username: settings.username, password: existingAuth.password });
		}

		const nextAuth = readWebDavAuth();
		return NextResponse.json(
			{ ok: true, settings, hasPassword: Boolean(nextAuth.password) },
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "保存 WebDAV 配置失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
