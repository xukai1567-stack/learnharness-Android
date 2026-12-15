import { PATHS } from "../../../config.ts";
import type { ChatRecord } from "../../core/contracts.ts";
import type { QdvlExportBundle } from "../../core/qdvl/types.ts";
import type { QdvlStore } from "../../store/qdvl.ts";
import {
	applyIncomingChatRecord,
	applyIncomingChatTombstones,
	applyIncomingLearningPathBundle,
	applyIncomingLearningPathTombstones,
	applyIncomingQdvlWorkspaceBundle,
	exportLearningPathBundle,
	exportQdvlWorkspaceForSync,
	readChatForSync,
	scanChatsForSync,
	scanLearningPathsForSync,
	summarizeQdvlWorkspacesForSync,
	type ChatSyncSummary,
	type LearningPathSyncBundle,
	type LearningPathSyncSummary,
	type QdvlWorkspaceSyncSummary,
} from "./lan-assets.ts";
import type { LanBridgeClient } from "./lan-client.ts";
import {
	applyLanControlExchange,
	buildLocalExchangePayload,
	type LanControlExchangePayload,
	type LanControlExchangeResult,
	type LanRemoteBookSummary,
} from "./lan-protocol.ts";
import {
	buildLibraryDocTransferManifest,
	readLibraryDocTransferChunk,
	type LibraryManagerLike,
} from "./lan-transfer.ts";

export interface FullLanExchangePayload extends LanControlExchangePayload {
	qdvlWorkspaces?: QdvlWorkspaceSyncSummary[];
	learningPaths?: LearningPathSyncSummary[];
	learningPathTombstones?: Record<string, string>;
	chats?: ChatSyncSummary[];
	chatTombstones?: Record<string, string>;
}

export interface FullLanSyncResult {
	control: LanControlExchangeResult;
	pulledQdvlBundles: number;
	pushedQdvlBundles: number;
	pulledLearningPaths: number;
	pushedLearningPaths: number;
	pulledChats: number;
	pushedChats: number;
	deletedLearningPaths: number;
	deletedChats: number;
}

export function buildFullLanExchange(opts: {
	store: QdvlStore;
	peerKeyId: string;
	deviceName?: string;
	dataDir?: string;
	books?: LanRemoteBookSummary[];
}): FullLanExchangePayload {
	const dataDir = opts.dataDir ?? PATHS.data;
	const base = buildLocalExchangePayload(opts.store, {
		peerKeyId: opts.peerKeyId,
		deviceName: opts.deviceName,
		dataDir,
		books: opts.books,
	});
	const lpScan = scanLearningPathsForSync(dataDir);
	const chatScan = scanChatsForSync(dataDir);
	const qdvlWorkspaces = summarizeQdvlWorkspacesForSync(opts.store);
	return {
		...base,
		qdvlWorkspaces,
		learningPaths: lpScan.paths,
		learningPathTombstones: lpScan.tombstones,
		chats: chatScan.chats,
		chatTombstones: chatScan.tombstones,
	};
}

export function applyFullLanExchange(opts: {
	store: QdvlStore;
	payload: FullLanExchangePayload;
	dataDir?: string;
	localBooks?: LanRemoteBookSummary[];
}): {
	control: LanControlExchangeResult;
	deletedLearningPaths: number;
	deletedChats: number;
} {
	const dataDir = opts.dataDir ?? PATHS.data;
	const control = applyLanControlExchange(opts.store, opts.payload, {
		dataDir,
		localBooks: opts.localBooks,
	});
	const lpDel = opts.payload.learningPathTombstones
		? applyIncomingLearningPathTombstones(opts.payload.learningPathTombstones, dataDir)
		: { deletedIds: [] };
	const chatDel = opts.payload.chatTombstones
		? applyIncomingChatTombstones(opts.payload.chatTombstones, dataDir)
		: { deletedIds: [] };
	return {
		control,
		deletedLearningPaths: lpDel.deletedIds.length,
		deletedChats: chatDel.deletedIds.length,
	};
}

export async function runBidirectionalPeerSync(opts: {
	store: QdvlStore;
	bridge: LanBridgeClient;
	peerKeyId: string;
	host: string;
	port: number;
	dataDir?: string;
	localBooks?: LanRemoteBookSummary[];
}): Promise<FullLanSyncResult> {
	const dataDir = opts.dataDir ?? PATHS.data;
	const localPayload = buildFullLanExchange({
		store: opts.store,
		peerKeyId: opts.peerKeyId,
		dataDir,
		books: opts.localBooks,
	});

	const remotePayload = await opts.bridge.requestPeerJson<FullLanExchangePayload>({
		host: opts.host,
		port: opts.port,
		peerKeyId: opts.peerKeyId,
		path: "/api/lan/internal/exchange",
		method: "POST",
		body: localPayload,
	});

	const applied = applyFullLanExchange({
		store: opts.store,
		payload: remotePayload,
		dataDir,
		localBooks: opts.localBooks,
	});

	let pulledQdvlBundles = 0;
	let pushedQdvlBundles = 0;
	let pulledLearningPaths = 0;
	let pushedLearningPaths = 0;
	let pulledChats = 0;
	let pushedChats = 0;

	const peer = opts.store.getLanPeer(opts.peerKeyId);
	const peerName = peer?.displayName;

	// 1. QDVL Workspaces
	const localWsBySyncId = new Map(
		(localPayload.qdvlWorkspaces ?? []).map((w) => [w.courseSyncId, w]),
	);
	for (const remoteWs of remotePayload.qdvlWorkspaces ?? []) {
		const localWs = localWsBySyncId.get(remoteWs.courseSyncId);
		if (!localWs || remoteWs.updatedAt > localWs.updatedAt) {
			const bundle = await opts.bridge.requestPeerJson<
				QdvlExportBundle & { courseSyncId?: string; courseTitle?: string }
			>({
				host: opts.host,
				port: opts.port,
				peerKeyId: opts.peerKeyId,
				path: `/api/lan/internal/qdvl-bundle?workspaceId=${encodeURIComponent(remoteWs.workspaceId)}&courseId=${encodeURIComponent(remoteWs.courseId)}`,
				method: "GET",
			});
			applyIncomingQdvlWorkspaceBundle(opts.store, bundle);
			pulledQdvlBundles++;
		}
	}
	const remoteWsBySyncId = new Map(
		(remotePayload.qdvlWorkspaces ?? []).map((w) => [w.courseSyncId, w]),
	);
	for (const localWs of localPayload.qdvlWorkspaces ?? []) {
		const remoteWs = remoteWsBySyncId.get(localWs.courseSyncId);
		if (!remoteWs || localWs.updatedAt > remoteWs.updatedAt) {
			const bundle = exportQdvlWorkspaceForSync(opts.store, localWs.workspaceId, localWs.courseId);
			if (bundle) {
				await opts.bridge.requestPeerJson({
					host: opts.host,
					port: opts.port,
					peerKeyId: opts.peerKeyId,
					path: "/api/lan/internal/qdvl-bundle",
					method: "POST",
					body: bundle,
				});
				pushedQdvlBundles++;
			}
		}
	}

	// 2. Learning Paths
	const localLpById = new Map((localPayload.learningPaths ?? []).map((p) => [p.id, p]));
	for (const remoteLp of remotePayload.learningPaths ?? []) {
		const localLp = localLpById.get(remoteLp.id);
		if (!localLp || (remoteLp.sha256 !== localLp.sha256 && remoteLp.updatedAt > localLp.updatedAt)) {
			const bundle = await opts.bridge.requestPeerJson<LearningPathSyncBundle>({
				host: opts.host,
				port: opts.port,
				peerKeyId: opts.peerKeyId,
				path: `/api/lan/internal/learning-path?id=${encodeURIComponent(remoteLp.id)}`,
				method: "GET",
			});
			const res = applyIncomingLearningPathBundle(bundle, dataDir);
			if (res.applied) pulledLearningPaths++;
		}
	}
	const remoteLpById = new Map((remotePayload.learningPaths ?? []).map((p) => [p.id, p]));
	for (const localLp of localPayload.learningPaths ?? []) {
		const remoteLp = remoteLpById.get(localLp.id);
		if (!remoteLp || (localLp.sha256 !== remoteLp.sha256 && localLp.updatedAt > remoteLp.updatedAt)) {
			const bundle = exportLearningPathBundle(localLp.id, dataDir);
			if (bundle) {
				await opts.bridge.requestPeerJson({
					host: opts.host,
					port: opts.port,
					peerKeyId: opts.peerKeyId,
					path: "/api/lan/internal/learning-path",
					method: "POST",
					body: bundle,
				});
				pushedLearningPaths++;
			}
		}
	}

	// 3. AI Chats
	const localChatById = new Map((localPayload.chats ?? []).map((c) => [c.id, c]));
	for (const remoteChat of remotePayload.chats ?? []) {
		const localChat = localChatById.get(remoteChat.id);
		if (!localChat || remoteChat.sha256 !== localChat.sha256) {
			const record = await opts.bridge.requestPeerJson<ChatRecord>({
				host: opts.host,
				port: opts.port,
				peerKeyId: opts.peerKeyId,
				path: `/api/lan/internal/chat?id=${encodeURIComponent(remoteChat.id)}`,
				method: "GET",
			});
			const res = applyIncomingChatRecord(record, { peerName, dataDir });
			if (res.status === "created" || res.status === "merged" || res.status === "forked") {
				pulledChats++;
			}
		}
	}
	const remoteChatById = new Map((remotePayload.chats ?? []).map((c) => [c.id, c]));
	for (const localChat of localPayload.chats ?? []) {
		const remoteChat = remoteChatById.get(localChat.id);
		if (!remoteChat || (localChat.sha256 !== remoteChat.sha256 && localChat.updatedAt > remoteChat.updatedAt)) {
			const record = readChatForSync(localChat.id, dataDir);
			if (record) {
				await opts.bridge.requestPeerJson({
					host: opts.host,
					port: opts.port,
					peerKeyId: opts.peerKeyId,
					path: "/api/lan/internal/chat",
					method: "POST",
					body: record,
				});
				pushedChats++;
			}
		}
	}

	const summary = `positions:${applied.control.appliedPositions},exams:${applied.control.appliedExams},qdvl:${pulledQdvlBundles}/${pushedQdvlBundles},lp:${pulledLearningPaths}/${pushedLearningPaths},chats:${pulledChats}/${pushedChats}`;
	opts.store.recordLanPeerSyncResult(opts.peerKeyId, summary);

	return {
		control: applied.control,
		pulledQdvlBundles,
		pushedQdvlBundles,
		pulledLearningPaths,
		pushedLearningPaths,
		pulledChats,
		pushedChats,
		deletedLearningPaths: applied.deletedLearningPaths,
		deletedChats: applied.deletedChats,
	};
}

export async function runLanSelfTest(opts: {
	store: QdvlStore;
	bridge: LanBridgeClient;
	mgr?: LibraryManagerLike;
	dataDir?: string;
}): Promise<{
	ok: boolean;
	steps: Array<{ id: string; ok: boolean; detail: string }>;
}> {
	const steps: Array<{ id: string; ok: boolean; detail: string }> = [];

	// 1. local_service
	try {
		const health = await opts.bridge.health();
		steps.push({
			id: "local_service",
			ok: Boolean(health.ok),
			detail: health.ok ? `peerKeyId=${health.peerKeyId ?? "unknown"}` : "Bridge health returned false",
		});
	} catch (err) {
		steps.push({
			id: "local_service",
			ok: false,
			detail: err instanceof Error ? err.message : String(err),
		});
	}

	// 2. peer_mtls
	try {
		const peers = opts.store.listLanPeers({ includeRevoked: false });
		const activePeer = peers.find((p) => p.lastHost && p.lastPort);
		if (!activePeer) {
			steps.push({ id: "peer_mtls", ok: true, detail: "No paired peer with endpoint; skipped mTLS probe" });
		} else {
			await opts.bridge.requestPeerJson({
				host: activePeer.lastHost!,
				port: activePeer.lastPort!,
				peerKeyId: activePeer.peerKeyId,
				path: "/api/lan/status",
				method: "GET",
			});
			steps.push({ id: "peer_mtls", ok: true, detail: `Verified mTLS with ${activePeer.displayName}` });
		}
	} catch (err) {
		steps.push({
			id: "peer_mtls",
			ok: false,
			detail: err instanceof Error ? err.message : String(err),
		});
	}

	// 3. six_asset_exchange
	try {
		const payload = buildFullLanExchange({
			store: opts.store,
			peerKeyId: "selftest",
			dataDir: opts.dataDir,
		});
		steps.push({
			id: "six_asset_exchange",
			ok: true,
			detail: `courses=${payload.courses.length},exams=${payload.exams?.length ?? 0},qdvl=${payload.qdvlWorkspaces?.length ?? 0},lp=${payload.learningPaths?.length ?? 0},chats=${payload.chats?.length ?? 0}`,
		});
	} catch (err) {
		steps.push({
			id: "six_asset_exchange",
			ok: false,
			detail: err instanceof Error ? err.message : String(err),
		});
	}

	// 4. chunk_pipeline
	try {
		if (opts.mgr) {
			// Verify manifest & chunk helpers are callable
			const docs = opts.store.listReadingPositions();
			const firstDocId = docs[0]?.docId;
			if (firstDocId && opts.mgr.store.getDocument(firstDocId)) {
				const manifest = await buildLibraryDocTransferManifest(opts.mgr, firstDocId);
				if (manifest.files[0]) {
					await readLibraryDocTransferChunk(opts.mgr, firstDocId, manifest.files[0].relativePath, 0, 64);
				}
			}
		}
		steps.push({ id: "chunk_pipeline", ok: true, detail: "Chunk pipeline ready" });
	} catch (err) {
		steps.push({
			id: "chunk_pipeline",
			ok: false,
			detail: err instanceof Error ? err.message : String(err),
		});
	}

	return {
		ok: steps.every((s) => s.ok),
		steps,
	};
}
