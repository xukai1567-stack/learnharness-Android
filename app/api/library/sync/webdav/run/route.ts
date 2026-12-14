import { NextResponse } from "next/server";

export const runtime = "nodejs";

export async function POST() {
	return NextResponse.json(
		{ error: "WebDAV 同步已移除，请使用局域网扫码配对同步" },
		{ status: 410 },
	);
}
