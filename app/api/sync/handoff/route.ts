import { NextResponse } from "next/server";
import type { QdvlReadingPosition } from "@/src/core";
import {
	getHandoffStatus,
	getLibraryManager,
	getQdvlStore,
	getSyncMode,
	readWebDavSyncSettings,
	syncHandoffWithWebDav,
	WebdavBlockedError,
} from "@/src/server";


const NO_STORE = { "Cache-Control": "no-store" };

function normalizeReadingPosition(raw: unknown): QdvlReadingPosition | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	const docSha256 = typeof obj.docSha256 === "string" ? obj.docSha256.trim() : "";
	const docTitle = typeof obj.docTitle === "string" ? obj.docTitle.trim() : "";
	const pageNo = typeof obj.pageNo === "number" && Number.isFinite(obj.pageNo) ? Math.max(1, Math.floor(obj.pageNo)) : 0;
	if (!docSha256 || !docTitle || pageNo < 1) return null;

	return {
		docSha256,
		...(typeof obj.docId === "string" && obj.docId.trim() ? { docId: obj.docId.trim() } : {}),
		docTitle,
		...(typeof obj.courseId === "string" ? { courseId: obj.courseId } : obj.courseId === null ? { courseId: null } : {}),
		pageNo,
		...(typeof obj.chapterIndex === "number" && Number.isFinite(obj.chapterIndex) ? { chapterIndex: obj.chapterIndex } : {}),
		...(typeof obj.scrollRatio === "number" && Number.isFinite(obj.scrollRatio) ? { scrollRatio: obj.scrollRatio } : {}),
		...(typeof obj.anchorText === "string" && obj.anchorText.trim() ? { anchorText: obj.anchorText.trim().slice(0, 240) } : {}),
		updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt.trim() : new Date().toISOString(),
		...(typeof obj.deviceId === "string" && obj.deviceId.trim() ? { deviceId: obj.deviceId.trim() } : {}),
		...(typeof obj.deviceLabel === "string" && obj.deviceLabel.trim() ? { deviceLabel: obj.deviceLabel.trim() } : {}),
	};
}

export async function GET(request: Request) {
	try {
		const url = new URL(request.url);
		const pull = url.searchParams.get("pull") === "1";
		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const settings = readWebDavSyncSettings(mgr.rootDir);

		const syncMode = getSyncMode(mgr.rootDir);

		if (pull && settings.baseUrl && syncMode === "webdav") {
			const report = await syncHandoffWithWebDav({
				direction: "pull",
				qdvlStore,
				rootDir: mgr.rootDir,
			});
			return NextResponse.json(
				{
					configured: true,
					ok: report.ok,
					deviceId: report.deviceId,
					deviceLabel: report.deviceLabel,
					pendingOutboxCount: report.pendingOutboxCount,
					suggestions: report.suggestions,
					lastCheckedAt: report.lastCheckedAt,
					pulledEvents: report.pulledEvents,
					downloadedBanks: report.downloadedBanks,
					errors: report.errors,
				},
				{ headers: NO_STORE },
			);
		}

		const status = getHandoffStatus({ qdvlStore, rootDir: mgr.rootDir });
		return NextResponse.json(status, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "获取跨设备手递状态失败" },
			{ status: 500, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = (await request.json()) as {
			action?: string;
			direction?: "both" | "push" | "pull";
			passphrase?: string;
			position?: unknown;
			positions?: unknown[];
			backgroundPush?: boolean;
		};

		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const action = body.action ?? "sync";

		if (action === "sync") {
			const syncMode = getSyncMode(mgr.rootDir);
			if (syncMode !== "webdav") {
				const err = new WebdavBlockedError(syncMode, "handoff sync");
				return NextResponse.json(
					{ error: err.message, code: err.code, mode: err.mode },
					{ status: err.statusCode, headers: NO_STORE },
				);
			}
			const direction =
				body.direction === "push" || body.direction === "pull" || body.direction === "both"
					? body.direction
					: "both";
			const report = await syncHandoffWithWebDav({
				direction,
				qdvlStore,
				rootDir: mgr.rootDir,
				encryptionPassphrase: typeof body.passphrase === "string" ? body.passphrase : undefined,
			});
			return NextResponse.json(report, { status: report.ok ? 200 : 502, headers: NO_STORE });
		}

		if (action === "save_reading") {
			const pos = normalizeReadingPosition(body.position);
			if (!pos) {
				return NextResponse.json(
					{ error: "无效的阅读进度参数（需要 docSha256、docTitle 与 pageNo）" },
					{ status: 400, headers: NO_STORE },
				);
			}
			const saved = qdvlStore.saveReadingPosition(pos);
			const settings = readWebDavSyncSettings(mgr.rootDir);
			if (body.backgroundPush !== false && settings.baseUrl && getSyncMode(mgr.rootDir) === "webdav") {
				void syncHandoffWithWebDav({
					direction: "push",
					qdvlStore,
					rootDir: mgr.rootDir,
				}).catch(() => {
					// Background push failures keep events in outbox for retry.
				});
			}
			return NextResponse.json(
				{
					ok: true,
					position: saved,
					pendingOutboxCount: qdvlStore.countPendingOutboxEvents(),
				},
				{ headers: NO_STORE },
			);
		}

		if (action === "migrate_reading") {
			const rawList = Array.isArray(body.positions) ? body.positions : [];
			const existingBySha = new Map(
				qdvlStore.listReadingPositions().map((p) => [p.docSha256.toLowerCase(), p]),
			);
			let migrated = 0;
			let skipped = 0;
			for (const item of rawList) {
				const pos = normalizeReadingPosition(item);
				if (!pos) {
					skipped++;
					continue;
				}
				const existing = existingBySha.get(pos.docSha256.toLowerCase());
				if (existing && existing.updatedAt >= pos.updatedAt) {
					skipped++;
					continue;
				}
				const saved = qdvlStore.saveReadingPosition(pos);
				existingBySha.set(pos.docSha256.toLowerCase(), saved);
				migrated++;
			}
			return NextResponse.json(
				{
					ok: true,
					migrated,
					skipped,
					pendingOutboxCount: qdvlStore.countPendingOutboxEvents(),
				},
				{ headers: NO_STORE },
			);
		}

		return NextResponse.json(
			{ error: `不支持的操作类型: ${String(action)}` },
			{ status: 400, headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "跨设备手递同步请求失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
