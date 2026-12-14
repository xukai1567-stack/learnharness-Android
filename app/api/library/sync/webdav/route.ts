import { NextResponse } from "next/server";

export const runtime = "nodejs";

const REMOVED = { error: "WebDAV 同步已移除，请使用局域网扫码配对同步" };

export async function GET() {
	return NextResponse.json(REMOVED, { status: 410 });
}

export async function POST() {
	return NextResponse.json(REMOVED, { status: 410 });
}
