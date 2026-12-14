import crypto from "node:crypto";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { LIBRARY_DIR } from "@/config";
import {
	computeMissingTransferPlan,
	createLanBridgeClient,
	executeLanTransfer,
	getLanTransferProgress,
	LanBridgeError,
	QdvlStore,
	type FrozenTransferManifest,
} from "@/src/server";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
	const transferId = req.nextUrl.searchParams.get("transferId")?.trim();
	if (!transferId) {
		return NextResponse.json({ error: "transferId is required" }, { status: 400 });
	}
	const progress = getLanTransferProgress(transferId);
	if (!progress) {
		return NextResponse.json({ error: "Transfer not found" }, { status: 404 });
	}
	return NextResponse.json({ ok: true, progress });
}

export async function POST(req: NextRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		transferId?: string;
		peerKeyId?: string;
		host?: string;
		port?: number;
		expectedCertSha256?: string;
		docId?: string;
		manifest?: FrozenTransferManifest;
		localExcludedDocIds?: string[];
		deletedDocTombstones?: string[];
		parsedSubdir?: string;
	};

	const docId = body.docId?.trim() || body.manifest?.docId?.trim();
	if (!docId) {
		return NextResponse.json({ error: "docId or manifest.docId is required" }, { status: 400 });
	}

	const localDocDir = path.join(LIBRARY_DIR, "docs", docId);

	// Plan-only mode when no peer/host is provided
	if (!body.peerKeyId && !body.host && body.manifest) {
		const plan = await computeMissingTransferPlan({
			manifest: body.manifest,
			localDocDir,
			localExcludedDocIds: new Set(body.localExcludedDocIds ?? []),
			deletedDocTombstones: new Set(body.deletedDocTombstones ?? []),
		});
		return NextResponse.json({ plan });
	}

	const store = new QdvlStore();
	try {
		const peerKeyId = body.peerKeyId?.trim();
		const peer = peerKeyId ? store.getLanPeer(peerKeyId) : null;
		const host = body.host?.trim() || peer?.lastHost || "";
		const port = typeof body.port === "number" && body.port > 0 ? body.port : (peer?.lastPort ?? 0);
		if (!host || !port) {
			return NextResponse.json({ error: "host and port (or paired peer endpoint) are required" }, { status: 400 });
		}

		const client = createLanBridgeClient();
		let manifest = body.manifest;
		if (!manifest) {
			const res = await client.fetchRemoteManifest<{ manifest: FrozenTransferManifest }>({
				peerKeyId,
				host,
				port,
				expectedCertSha256: body.expectedCertSha256?.trim() || peer?.certSha256,
				docId,
			});
			manifest = res.manifest;
		}
		if (!manifest?.docId) {
			return NextResponse.json({ error: "Failed to resolve remote manifest" }, { status: 502 });
		}

		const transferId = body.transferId?.trim() || `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const { progress, plan } = await executeLanTransfer({
			transferId,
			manifest,
			localDocDir,
			localExcludedDocIds: new Set(body.localExcludedDocIds ?? []),
			deletedDocTombstones: new Set(body.deletedDocTombstones ?? []),
			parsedSubdir: body.parsedSubdir,
			downloadFile: (fileReq) =>
				client.downloadRemoteFile({
					peerKeyId,
					host,
					port,
					expectedCertSha256: body.expectedCertSha256?.trim() || peer?.certSha256,
					...fileReq,
				}),
		});

		return NextResponse.json({ ok: true, transferId, progress, plan });
	} catch (err) {
		if (err instanceof LanBridgeError) {
			return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
		}
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	} finally {
		store.close();
	}
}
