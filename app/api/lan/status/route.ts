import { NextResponse } from "next/server";
import { createLanBridgeClient, getSyncMode, QdvlStore } from "@/src/server";

export const runtime = "nodejs";

export async function GET() {
	const store = new QdvlStore();
	try {
		const mode = getSyncMode();
		const peers = store.listLanPeers();
		const bridgeConfigured = Boolean(process.env.LH_LAN_BRIDGE_PORT?.trim());

		let selfHost = "";
		let selfPort = 0;
		let candidates: string[] = [];

		if (bridgeConfigured) {
			try {
				const client = createLanBridgeClient();
				const selfInfo = await client.getSelf<{
					host?: string;
					lanPort?: number;
					candidates?: string[];
				}>();
				selfHost = typeof selfInfo.host === "string" ? selfInfo.host : "";
				selfPort = typeof selfInfo.lanPort === "number" ? selfInfo.lanPort : 0;
				candidates = Array.isArray(selfInfo.candidates) ? selfInfo.candidates : [];
			} catch {
				// Bridge may still be starting.
			}
		}

		const enrichedPeers = await Promise.all(
			peers.map(async (peer) => {
				if (peer.revokedAt || peer.paused || !bridgeConfigured) {
					return {
						...peer,
						deviceName: peer.displayName,
						online: false,
						rttMs: null as number | null,
						latencyMs: null as number | null,
						diagnostic: peer.revokedAt
							? "已撤销配对"
							: peer.paused
								? "已暂停同步"
								: "局域网桥接未就绪",
					};
				}
				try {
					const client = createLanBridgeClient();
					const ping = await client.pingPeer<{
						online?: boolean;
						rttMs?: number;
						host?: string;
						port?: number;
						error?: string;
					}>({
						peerKeyId: peer.peerKeyId,
						host: peer.lastHost ?? undefined,
						port: peer.lastPort ?? undefined,
					});
					if (ping.online && ping.host && ping.port) {
						store.updateLanPeerEndpoint(peer.peerKeyId, ping.host, ping.port);
					}
					const rttMs = typeof ping.rttMs === "number" ? ping.rttMs : null;
					return {
						...peer,
						deviceName: peer.displayName,
						lastHost: ping.host || peer.lastHost,
						lastPort: ping.port || peer.lastPort,
						online: Boolean(ping.online),
						rttMs,
						latencyMs: rttMs,
						diagnostic: ping.online ? "在线" : (ping.error || "设备离线或不在同一局域网"),
					};
				} catch (err) {
					return {
						...peer,
						deviceName: peer.displayName,
						online: false,
						rttMs: null as number | null,
						latencyMs: null as number | null,
						diagnostic: err instanceof Error ? err.message : "连接超时",
					};
				}
			}),
		);

		return NextResponse.json({
			syncMode: mode,
			lanEnabled: mode === "lan_only",
			bridgeConfigured,
			localAddress: selfHost && selfPort ? `${selfHost}:${selfPort}` : null,
			selfHost,
			selfPort,
			candidates,
			peersCount: enrichedPeers.length,
			activePeersCount: enrichedPeers.filter((p) => !p.paused && !p.revokedAt).length,
			peers: enrichedPeers,
		});
	} finally {
		store.close();
	}
}
