import { NextResponse } from "next/server";
import {
	createLanBridgeClient,
	getLibraryManager,
	getQdvlStore,
	receiveLibraryDocOverLan,
	type FrozenTransferManifest,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
	try {
		const body = (await req.json()) as {
			peerKeyId?: string;
			remoteDocId?: string;
			host?: string;
			port?: number;
			courseId?: string | null;
		};
		const peerKeyId = body.peerKeyId?.trim();
		const remoteDocId = body.remoteDocId?.trim();
		if (!peerKeyId || !remoteDocId) {
			return NextResponse.json(
				{ error: "peerKeyId and remoteDocId are required" },
				{ status: 400 },
			);
		}

		const mgr = getLibraryManager();
		const qdvlStore = getQdvlStore(mgr.rootDir);
		const peer = qdvlStore.getLanPeer(peerKeyId);
		const host = body.host?.trim() || peer?.lastHost;
		const port = body.port ? Number(body.port) : peer?.lastPort;
		if (!host || !port) {
			return NextResponse.json(
				{ error: "Peer endpoint (host/port) is not available" },
				{ status: 400 },
			);
		}

		const bridge = createLanBridgeClient();
		const manifest = await bridge.requestPeerJson<FrozenTransferManifest>({
			host,
			port,
			peerKeyId,
			path: `/api/lan/internal/manifest?docId=${encodeURIComponent(remoteDocId)}`,
			method: "GET",
		});

		const result = await receiveLibraryDocOverLan({
			mgr,
			manifest,
			qdvlStore,
			courseId: body.courseId,
			fetchChunk: async (relPath, offset, length) => {
				const res = await bridge.requestPeerJson<{ dataBase64: string }>({
					host,
					port,
					peerKeyId,
					path: `/api/lan/internal/chunk?docId=${encodeURIComponent(remoteDocId)}&relPath=${encodeURIComponent(relPath)}&offset=${offset}&length=${length}`,
					method: "GET",
				});
				return Buffer.from(res.dataBase64, "base64");
			},
		});

		return NextResponse.json({
			ok: true,
			localDocId: result.localDocId,
			courseId: result.courseId,
			transferredBytes: result.transferredBytes,
		});
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 500 },
		);
	}
}
