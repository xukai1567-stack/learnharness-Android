"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	DownloadIcon,
	Loader2Icon,
	PauseIcon,
	PlayIcon,
	QrCodeIcon,
	RefreshCwIcon,
	ScanLineIcon,
	Trash2Icon,
	UploadIcon,
	WifiIcon,
	WifiOffIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type SyncModeClient = "off" | "lan_only";

interface LanPeerClient {
	peerKeyId: string;
	deviceName?: string;
	displayName?: string;
	fingerprint: string;
	paused: boolean;
	revokedAt: string | null;
	lastHost?: string | null;
	lastPort?: number | null;
	lastSyncAt?: string | null;
	lastSyncSummary?: string | null;
	certSha256?: string | null;
	online?: boolean;
	rttMs?: number | null;
	latencyMs?: number | null;
	diagnostic?: string | null;
}

interface LanStatusResponse {
	syncMode?: SyncModeClient;
	lanEnabled?: boolean;
	bridgeConfigured?: boolean;
	localAddress?: string | null;
	peersCount?: number;
	activePeersCount?: number;
	peers?: LanPeerClient[];
}

interface MissingBookItem {
	docId: string;
	title?: string;
	totalBytes?: number;
	missingBytes?: number;
	peerKeyId: string;
	peerName?: string;
}

interface TransferProgressState {
	transferId: string;
	docId: string;
	status: "pending" | "running" | "completed" | "failed";
	transferredBytes: number;
	totalBytes: number;
	speedBytesPerSec?: number;
	error?: string;
}

interface PeerRuntimeStatus {
	online: boolean;
	latencyMs: number | null;
	error?: string;
}

declare global {
	interface Window {
		lhAndroidLanShowQr?: () => Promise<string | null>;
		lhAndroidLanScanQr?: () => Promise<string | null>;
		lhAndroidLanPeerAction?: (action: "pause" | "resume" | "revoke", peerKeyId: string) => void;
		lhAndroidSyncExams?: () => void;
	}
}

export interface SyncDialogProps {
	open: boolean;
	uploadChunked: (file: File) => Promise<string>;
	onClose: () => void;
	onChanged: () => void;
	onError: (msg: string) => void;
	onSuccess: (msg: string) => void;
}

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRelativeTime(iso?: string | null): string {
	if (!iso) return "尚未同步";
	const ts = Date.parse(iso);
	if (Number.isNaN(ts)) return iso;
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return "刚刚";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins} 分钟前`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(hours / 24)} 天前`;
}

function parseSyncSummary(summary?: string | null): string {
	if (!summary) return "暂无同步明细";
	const parts = summary.split(",").reduce<Record<string, string>>((acc, item) => {
		const [k, v] = item.split(":");
		if (k && v !== undefined) acc[k.trim()] = v.trim();
		return acc;
	}, {});
	const pos = parts.pos ?? "0";
	const courses = parts.courses ?? parts.qdvl ?? "0";
	const exams = parts.exams ?? "0";
	const bank = parts.bank ?? parts.questions ?? "0";
	const paths = parts.paths ?? parts.roadmap ?? "0";
	const ai = parts.ai ?? parts.sessions ?? "0";
	const missing = parts.missing ?? "0";
	return `阅读进度 ${pos} · 课程/教材 ${courses} · 考试 ${exams} · 题库 ${bank} · 学习路径 ${paths} · AI 会话 ${ai} · 待接收教材 ${missing}`;
}

interface SelftestStepResult {
	step: "local_service" | "peer_mtls" | "six_asset_exchange" | "chunk_pipeline" | string;
	ok: boolean;
	rttMs?: number | null;
	detail?: string;
	hint?: string;
}

const SELFTEST_STEP_LABELS: Record<string, string> = {
	local_service: "本机局域网服务",
	peer_mtls: "设备 mTLS 握手",
	six_asset_exchange: "六类资产交换",
	chunk_pipeline: "分片传书通道",
};

export function SyncDialog({
	open,
	uploadChunked,
	onClose,
	onChanged,
	onError,
	onSuccess,
}: SyncDialogProps) {
	const [busy, setBusy] = useState<"import" | "qr" | "scan" | "sync" | "batch-transfer" | null>(null);
	const [syncingPeerId, setSyncingPeerId] = useState<string | null>(null);
	const [syncMode, setSyncMode] = useState<SyncModeClient>("off");
	const [bridgeConfigured, setBridgeConfigured] = useState(false);
	const [localAddress, setLocalAddress] = useState<string | null>(null);
	const [lanPeers, setLanPeers] = useState<LanPeerClient[]>([]);
	const [peerStatuses, setPeerStatuses] = useState<Record<string, PeerRuntimeStatus>>({});
	const [missingBooks, setMissingBooks] = useState<MissingBookItem[]>([]);
	const [transfers, setTransfers] = useState<Record<string, TransferProgressState>>({});
	const [showManualPair, setShowManualPair] = useState(false);
	const [generatedQrJson, setGeneratedQrJson] = useState<string | null>(null);
	const [pairInput, setPairInput] = useState("");
	const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
	const [selftestLoading, setSelftestLoading] = useState(false);
	const [selftestResults, setSelftestResults] = useState<SelftestStepResult[] | null>(null);
	const [pruningPeers, setPruningPeers] = useState(false);
	const bundleInputRef = useRef<HTMLInputElement>(null);
	const pollTimersRef = useRef<Record<string, ReturnType<typeof setInterval>>>({});

	const clearAllPollers = useCallback(() => {
		for (const timer of Object.values(pollTimersRef.current)) {
			clearInterval(timer);
		}
		pollTimersRef.current = {};
	}, []);

	useEffect(() => {
		return () => clearAllPollers();
	}, [clearAllPollers]);

	const loadLanStatus = useCallback(async () => {
		try {
			const res = await fetch("/api/lan/status", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json().catch(() => null)) as LanStatusResponse | null;
			if (!data) return;
			if (data.syncMode === "lan_only" || data.syncMode === "off") {
				setSyncMode(data.syncMode);
			}
			setBridgeConfigured(Boolean(data.bridgeConfigured));
			setLocalAddress(data.localAddress ?? null);
			if (Array.isArray(data.peers)) {
				setLanPeers(data.peers);
				setPeerStatuses((prev) => {
					const next = { ...prev };
					for (const p of data.peers!) {
						if (typeof p.online === "boolean") {
							next[p.peerKeyId] = {
								online: p.online,
								latencyMs: p.rttMs ?? p.latencyMs ?? null,
								error: p.online ? undefined : (p.diagnostic ?? undefined),
							};
						}
					}
					return next;
				});
			}
		} catch {
			// Ignore transient error.
		}
	}, []);

	useEffect(() => {
		if (open) {
			setDiagnosticError(null);
			void loadLanStatus();
		} else {
			clearAllPollers();
		}
	}, [open, loadLanStatus, clearAllPollers]);

	if (!open) return null;

	const activePeers = lanPeers.filter((p) => !p.revokedAt);

	const handleToggleLanSync = async (target: SyncModeClient) => {
		try {
			const res = await fetch("/api/sync/mode", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: target }),
			});
			if (!res.ok) throw new Error("切换局域网自动同步状态失败");
			setSyncMode(target);
			onSuccess(target === "lan_only" ? "已开启局域网自动同步" : "已关闭局域网自动同步");
			onChanged();
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	};

	const triggerSyncWithPeer = async (peer: LanPeerClient, silent = false): Promise<boolean> => {
		const peerName = peer.deviceName || peer.displayName || peer.peerKeyId;
		setSyncingPeerId(peer.peerKeyId);
		if (!silent) setDiagnosticError(null);
		const startedAt = performance.now();
		try {
			const res = await fetch("/api/lan/sync", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					peerKeyId: peer.peerKeyId,
					host: peer.lastHost ?? undefined,
					port: peer.lastPort ?? undefined,
					expectedCertSha256: peer.certSha256 ?? undefined,
				}),
			});
			const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				errors?: string[];
				appliedPositions?: number;
				appliedExams?: number;
				appliedExamTombstones?: number;
				appliedQdvlEvents?: number;
				missingBooks?: Array<{ docId: string; title?: string; totalBytes?: number; missingBytes?: number }>;
			};

			if ((data.appliedExams ?? 0) > 0 || (data.appliedExamTombstones ?? 0) > 0) {
				window.lhAndroidSyncExams?.();
			}

			const hasErrors = Array.isArray(data.errors) && data.errors.length > 0;
			if (!res.ok || data.ok === false || hasErrors) {
				const errMsg = data.error || (hasErrors ? data.errors!.join("；") : `与 ${peerName} 同步失败（设备离线或不可达）`);
				setPeerStatuses((prev) => ({
					...prev,
					[peer.peerKeyId]: {
						online: false,
						latencyMs: null,
						error: errMsg,
					},
				}));
				setDiagnosticError(errMsg);
				if (!silent) {
					onError(errMsg);
				}
				return false;
			}

			setPeerStatuses((prev) => ({
				...prev,
				[peer.peerKeyId]: { online: true, latencyMs },
			}));

			if (Array.isArray(data.missingBooks)) {
				const mapped: MissingBookItem[] = data.missingBooks.map((b) => ({
					docId: b.docId,
					title: b.title,
					totalBytes: b.totalBytes,
					missingBytes: b.missingBytes ?? b.totalBytes,
					peerKeyId: peer.peerKeyId,
					peerName,
				}));
				setMissingBooks((prev) => {
					const others = prev.filter((item) => item.peerKeyId !== peer.peerKeyId);
					return [...others, ...mapped];
				});
			}

			await loadLanStatus();
			onChanged();
			if (!silent) {
				onSuccess(
					`已与 ${peerName} 完成双向同步（进度 ${data.appliedPositions ?? 0}，考试 ${data.appliedExams ?? 0}）`,
				);
			}
			return true;
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : "网络连接失败";
			setPeerStatuses((prev) => ({
				...prev,
				[peer.peerKeyId]: {
					online: false,
					latencyMs: null,
					error: errMsg,
				},
			}));
			setDiagnosticError(errMsg);
			if (!silent) {
				onError(errMsg);
			}
			return false;
		} finally {
			setSyncingPeerId(null);
		}
	};

	const handleSyncAllPeers = async () => {
		const targets = activePeers.filter((p) => !p.paused);
		if (targets.length === 0) {
			onError("暂无可同步的已配对设备，请先扫码配对。");
			return;
		}
		setBusy("sync");
		try {
			let successCount = 0;
			for (const peer of targets) {
				if (await triggerSyncWithPeer(peer, true)) {
					successCount++;
				}
			}
			if (successCount === 0) {
				onError("全部设备同步失败，请确认对方 App 在前台且处于同一 Wi-Fi/热点");
			} else {
				onSuccess(`已完成 ${successCount}/${targets.length} 台设备的局域网双向同步`);
			}
		} finally {
			setBusy(null);
		}
	};

	const submitPairingJson = async (rawJson: string) => {
		setDiagnosticError(null);
		try {
			const parsed = JSON.parse(rawJson.trim()) as {
				v?: number;
				name?: string;
				candidates?: string[];
				token?: string;
				exp?: number;
				peerKeyId?: string;
				deviceName?: string;
				displayName?: string;
				fingerprint?: string;
				host?: string;
				port?: number;
				certSha256?: string;
			};
			const isRawQr = parsed.v === 1 && Boolean(parsed.token);
			const resolvedName = parsed.deviceName || parsed.displayName || parsed.name;
			if (!parsed.peerKeyId || !resolvedName || (!parsed.fingerprint && !isRawQr)) {
				throw new Error("配对信息缺少必要字段（peerKeyId / name / token 或 fingerprint）");
			}
			const res = await fetch("/api/lan/pair", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...parsed,
					deviceName: resolvedName,
					host: parsed.host,
					port: parsed.port,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string; peer?: LanPeerClient };
			if (!res.ok) throw new Error(data.error || "保存配对设备失败");
			await loadLanStatus();
			onSuccess(`已配对设备：${resolvedName}`);
			setPairInput("");
			setShowManualPair(false);

			// 扫码配对成功后自动触发首次双向同步
			const pairedPeer: LanPeerClient = data.peer ?? {
				peerKeyId: parsed.peerKeyId,
				deviceName: resolvedName,
				fingerprint: parsed.fingerprint || parsed.token || "",
				paused: false,
				revokedAt: null,
				lastHost: parsed.host ?? null,
				lastPort: parsed.port ?? null,
				certSha256: parsed.certSha256 ?? null,
			};
			await triggerSyncWithPeer(pairedPeer, false);
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);
			setDiagnosticError(errMsg);
			throw err;
		}
	};

	const handleSelftest = async () => {
		setSelftestLoading(true);
		setDiagnosticError(null);
		try {
			const res = await fetch("/api/lan/selftest", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				steps?: SelftestStepResult[];
				error?: string;
			};
			if (Array.isArray(data.steps)) {
				setSelftestResults(data.steps);
			} else if (!res.ok) {
				throw new Error(data.error || "通路自检失败");
			}
		} catch (err) {
			onError(err instanceof Error ? err.message : "通路自检失败");
		} finally {
			setSelftestLoading(false);
		}
	};

	const handlePruneDuplicates = async () => {
		setPruningPeers(true);
		try {
			const res = await fetch("/api/lan/peers", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "prune_duplicates" }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string; removed?: number };
			if (!res.ok) throw new Error(data.error || "清理失效设备失败");
			await loadLanStatus();
			onSuccess(`已清理 ${data.removed ?? 0} 台失效或重复设备`);
		} catch (err) {
			onError(err instanceof Error ? err.message : "清理失效设备失败");
		} finally {
			setPruningPeers(false);
		}
	};

	const handleShowQr = async () => {
		setBusy("qr");
		try {
			if (typeof window.lhAndroidLanShowQr === "function") {
				const qrPayload = await window.lhAndroidLanShowQr();
				if (qrPayload) setGeneratedQrJson(qrPayload);
				else onError("未能生成本机配对二维码");
			} else {
				const fallback = JSON.stringify({
					peerKeyId: `local-${Date.now()}`,
					deviceName: "本机设备",
					fingerprint: "local-preview",
					host: localAddress?.split(":")[0] ?? "",
					port: Number(localAddress?.split(":")[1] ?? 0) || undefined,
				});
				setGeneratedQrJson(fallback);
			}
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	const handleScanQr = async () => {
		setBusy("scan");
		try {
			if (typeof window.lhAndroidLanScanQr === "function") {
				const scanned = await window.lhAndroidLanScanQr();
				if (scanned) await submitPairingJson(scanned);
			} else {
				setShowManualPair(true);
			}
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	const handlePeerAction = async (peerKeyId: string, action: "pause" | "resume" | "revoke") => {
		try {
			const res = await fetch("/api/lan/peers", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ peerKeyId, action }),
			});
			if (!res.ok) throw new Error("更新设备状态失败");
			if (typeof window.lhAndroidLanPeerAction === "function") {
				window.lhAndroidLanPeerAction(action, peerKeyId);
			}
			await loadLanStatus();
			onSuccess(action === "revoke" ? "已撤销设备配对" : action === "pause" ? "已暂停该设备同步" : "已恢复该设备同步");
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	};

	const startTransferPolling = (transferId: string, docId: string) => {
		if (pollTimersRef.current[docId]) {
			clearInterval(pollTimersRef.current[docId]);
		}
		pollTimersRef.current[docId] = setInterval(async () => {
			try {
				const res = await fetch(`/api/lan/transfer?transferId=${encodeURIComponent(transferId)}`, {
					cache: "no-store",
				});
				if (!res.ok) return;
				const data = (await res.json().catch(() => null)) as { progress?: TransferProgressState } | null;
				if (!data?.progress) return;
				setTransfers((prev) => ({ ...prev, [docId]: data.progress! }));
				if (data.progress.status === "completed" || data.progress.status === "failed") {
					clearInterval(pollTimersRef.current[docId]);
					delete pollTimersRef.current[docId];
					if (data.progress.status === "completed") {
						setMissingBooks((prev) => prev.filter((b) => b.docId !== docId));
						onChanged();
					}
				}
			} catch {
				// Ignore transient polling error.
			}
		}, 500);
	};

	const handleReceiveBook = async (book: MissingBookItem) => {
		const peer = lanPeers.find((p) => p.peerKeyId === book.peerKeyId);
		const transferId = `tr_${Date.now().toString(36)}_${book.docId.slice(0, 6)}`;
		setTransfers((prev) => ({
			...prev,
			[book.docId]: {
				transferId,
				docId: book.docId,
				status: "running",
				transferredBytes: 0,
				totalBytes: book.missingBytes ?? book.totalBytes ?? 0,
				speedBytesPerSec: 0,
			},
		}));
		startTransferPolling(transferId, book.docId);

		try {
			const res = await fetch("/api/lan/transfer", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					transferId,
					peerKeyId: book.peerKeyId,
					host: peer?.lastHost ?? undefined,
					port: peer?.lastPort ?? undefined,
					expectedCertSha256: peer?.certSha256 ?? undefined,
					docId: book.docId,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				progress?: TransferProgressState;
			};
			if (!res.ok) {
				throw new Error(data.error || "接收教材失败");
			}
			if (data.progress) {
				setTransfers((prev) => ({ ...prev, [book.docId]: data.progress! }));
			}
			setMissingBooks((prev) => prev.filter((b) => b.docId !== book.docId));
			onChanged();
			onSuccess(`已接收教材：${book.title || book.docId}`);
		} catch (err) {
			setTransfers((prev) => ({
				...prev,
				[book.docId]: {
					...(prev[book.docId] ?? {
						transferId,
						docId: book.docId,
						transferredBytes: 0,
						totalBytes: book.missingBytes ?? 0,
					}),
					status: "failed",
					error: err instanceof Error ? err.message : String(err),
				},
			}));
			onError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleReceiveAllBooks = async () => {
		if (missingBooks.length === 0) return;
		setBusy("batch-transfer");
		try {
			for (const book of [...missingBooks]) {
				await handleReceiveBook(book);
			}
		} finally {
			setBusy(null);
		}
	};

	const handleBundleImport = async (file: File) => {
		setBusy("import");
		try {
			const filePath = await uploadChunked(file);
			const res = await fetch("/api/library/sync/import", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ filePath }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) throw new Error(data.error || "导入迁移包失败");
			onChanged();
			onSuccess("已导入离线迁移包");
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
			<div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-xl">
				<div className="flex items-start justify-between gap-3">
					<div>
						<h3 className="text-base font-semibold">局域网同步与传书</h3>
						<p className="mt-0.5 text-xs text-muted-foreground">
							同一局域网设备间直接双向同步阅读进度、课程/教材、考试、题库、学习路径与 AI 会话。
						</p>
					</div>
					<Button type="button" variant="ghost" size="icon-sm" onClick={onClose} aria-label="关闭">
						<XIcon className="size-4" />
					</Button>
				</div>

				{/* 顶部状态栏：本机地址、服务状态、自动同步开关 */}
				<div className="mt-4 rounded-lg border border-border bg-muted/20 p-3 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="space-y-1">
							<div className="flex items-center gap-2">
								<span className="text-muted-foreground">本机局域网地址：</span>
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
									{localAddress || "等待局域网服务分配"}
								</code>
							</div>
							<div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
								<span
									className={`inline-block size-2 rounded-full ${
										bridgeConfigured ? "bg-emerald-500" : "bg-amber-500"
									}`}
								/>
								<span>{bridgeConfigured ? "局域网传输服务已就绪" : "局域网桥接服务未配置或待启动"}</span>
							</div>
						</div>
						<Button
							type="button"
							size="sm"
							variant={syncMode === "lan_only" ? "default" : "outline"}
							onClick={() => void handleToggleLanSync(syncMode === "lan_only" ? "off" : "lan_only")}
						>
							{syncMode === "lan_only" ? "自动同步：已开启" : "自动同步：已关闭"}
						</Button>
					</div>
				</div>

				{/* 主操作区 */}
				<div className="mt-4 flex flex-wrap gap-2">
					<Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void handleShowQr()}>
						{busy === "qr" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <QrCodeIcon className="mr-1.5 size-3.5" />}
						展示本机配对二维码
					</Button>
					<Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void handleScanQr()}>
						{busy === "scan" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <ScanLineIcon className="mr-1.5 size-3.5" />}
						扫码配对
					</Button>
					<Button type="button" size="sm" disabled={busy !== null || activePeers.length === 0} onClick={() => void handleSyncAllPeers()}>
						{busy === "sync" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <RefreshCwIcon className="mr-1.5 size-3.5" />}
						立即同步
					</Button>
					<Button type="button" size="sm" variant="outline" disabled={selftestLoading} onClick={() => void handleSelftest()}>
						{selftestLoading ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <WifiIcon className="mr-1.5 size-3.5" />}
						通路自检
					</Button>
				</div>

				{selftestResults && (
					<div className="mt-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
						<div className="mb-2 font-medium">局域网通路自检结果</div>
						<div className="space-y-1.5">
							{selftestResults.map((item) => (
								<div key={item.step} className="flex items-start justify-between gap-2">
									<div className="flex items-start gap-1.5">
										{item.ok ? (
											<CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
										) : (
											<WifiOffIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
										)}
										<div>
											<div className="font-medium">
												{SELFTEST_STEP_LABELS[item.step] ?? item.step}
												{item.detail ? <span className="ml-1.5 font-normal text-muted-foreground">{item.detail}</span> : null}
											</div>
											{!item.ok && (
												<div className="text-[11px] text-amber-600 dark:text-amber-400">
													{item.hint || "如遇校园网/AP 隔离，请开启手机热点后重试"}
												</div>
											)}
										</div>
									</div>
									{typeof item.rttMs === "number" && (
										<span className="shrink-0 font-mono text-[11px] text-muted-foreground">{item.rttMs} ms</span>
									)}
								</div>
							))}
						</div>
					</div>
				)}

				{/* 错误诊断提示条 */}
				{diagnosticError && (
					<div className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
						<div className="font-medium">连接或同步异常：{diagnosticError}</div>
						<div className="mt-1 text-[11px] opacity-90">
							请确认两台设备在同一 Wi-Fi 或手机热点，且对方 App 保持在前台。
						</div>
					</div>
				)}

				{generatedQrJson && (
					<div className="mt-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
						<div className="mb-1 flex items-center justify-between font-medium">
							<span>本机配对信息（供对方扫码或粘贴）</span>
							<button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setGeneratedQrJson(null)}>
								收起
							</button>
						</div>
						<pre className="max-h-24 overflow-auto break-all whitespace-pre-wrap rounded bg-background p-2 font-mono text-[11px]">
							{generatedQrJson}
						</pre>
					</div>
				)}

				{showManualPair && (
					<div className="mt-3 space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
						<div className="font-medium">粘贴对方设备配对 JSON</div>
						<Input
							value={pairInput}
							onChange={(e) => setPairInput(e.target.value)}
							placeholder='{"peerKeyId":"...","deviceName":"...","fingerprint":"...","host":"192.168.x.x","port":...}'
						/>
						<div className="flex justify-end gap-2">
							<Button type="button" size="sm" variant="ghost" onClick={() => setShowManualPair(false)}>
								取消
							</Button>
							<Button
								type="button"
								size="sm"
								onClick={() => void submitPairingJson(pairInput).catch((err) => onError(err instanceof Error ? err.message : String(err)))}
							>
								确认配对并同步
							</Button>
						</div>
					</div>
				)}

				{/* 已配对设备列表 */}
				<div className="mt-5 space-y-2">
					<div className="flex items-center justify-between gap-2">
						<div className="text-xs font-medium text-muted-foreground">已配对设备（{activePeers.length}）</div>
						{(activePeers.length > 1 || activePeers.some((p) => p.online === false)) && (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								disabled={pruningPeers}
								onClick={() => void handlePruneDuplicates()}
								className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
							>
								{pruningPeers ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : <Trash2Icon className="mr-1 size-3" />}
								清理失效设备
							</Button>
						)}
					</div>
					{activePeers.length === 0 ? (
						<div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
							暂无已配对设备，请点击上方「扫码配对」或「展示本机配对二维码」。
						</div>
					) : (
						activePeers.map((peer) => {
							const status = peerStatuses[peer.peerKeyId];
							const peerName = peer.deviceName || peer.displayName || peer.peerKeyId;
							const isOnline = status?.online ?? peer.online ?? false;
							const latency = status?.latencyMs ?? peer.rttMs ?? peer.latencyMs ?? null;
							const peerDiagnostic = status?.error ?? peer.diagnostic ?? null;
							const isSyncingThis = syncingPeerId === peer.peerKeyId;
							return (
								<div key={peer.peerKeyId} className="rounded-lg border border-border p-3 text-xs">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex items-center gap-2">
											<span
												className={`inline-block size-2.5 rounded-full ${
													isOnline ? "bg-emerald-500" : "bg-muted-foreground/40"
												}`}
												title={isOnline ? "在线" : "离线/未探测"}
											/>
											<span className="font-medium">{peerName}</span>
											{isOnline && latency != null && (
												<span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
													<WifiIcon className="size-3" />
													{latency} ms
												</span>
											)}
											{!isOnline && peerDiagnostic && (
												<span className="inline-flex items-center gap-0.5 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
													<WifiOffIcon className="size-3" />
													离线
												</span>
											)}
										</div>
										<div className="flex items-center gap-1">
											<Button
												type="button"
												size="xs"
												variant="outline"
												disabled={peer.paused || isSyncingThis}
												onClick={() => void triggerSyncWithPeer(peer)}
											>
												{isSyncingThis ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : <RefreshCwIcon className="mr-1 size-3" />}
												立即同步
											</Button>
											<Button
												type="button"
												size="xs"
												variant="ghost"
												onClick={() => void handlePeerAction(peer.peerKeyId, peer.paused ? "resume" : "pause")}
												title={peer.paused ? "恢复同步" : "暂停同步"}
											>
												{peer.paused ? <PlayIcon className="size-3" /> : <PauseIcon className="size-3" />}
											</Button>
											<Button
												type="button"
												size="xs"
												variant="ghost"
												onClick={() => void handlePeerAction(peer.peerKeyId, "revoke")}
												title="撤销配对"
											>
												<Trash2Icon className="size-3 text-destructive" />
											</Button>
										</div>
									</div>

									<div className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground">
										<div>
											地址：{peer.lastHost && peer.lastPort ? `${peer.lastHost}:${peer.lastPort}` : "未知（等待同步发现）"} · 最近同步：{formatRelativeTime(peer.lastSyncAt)}
										</div>
										<div>{parseSyncSummary(peer.lastSyncSummary)}</div>
										{!isOnline && peerDiagnostic && (
											<div className="text-amber-600 dark:text-amber-400">
												离线诊断：{peerDiagnostic}（请确认两台设备在同一 Wi-Fi 或手机热点，且对方 App 保持在前台）
											</div>
										)}
									</div>
								</div>
							);
						})
					)}
				</div>

				{/* 对方设备上的可接收教材 */}
				<div className="mt-5 space-y-2">
					<div className="flex items-center justify-between">
						<span className="text-xs font-medium text-muted-foreground">
							对方设备上的可接收教材（{missingBooks.length}）
						</span>
						{missingBooks.length > 0 && (
							<Button
								type="button"
								size="xs"
								disabled={busy === "batch-transfer"}
								onClick={() => void handleReceiveAllBooks()}
							>
								{busy === "batch-transfer" ? (
									<Loader2Icon className="mr-1 size-3 animate-spin" />
								) : (
									<DownloadIcon className="mr-1 size-3" />
								)}
								一键全部接收
							</Button>
						)}
					</div>
					{missingBooks.length === 0 ? (
						<div className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
							当前没有检测到缺失教材；点击「立即同步」可拉取对方最新书单。
						</div>
					) : (
						<div className="space-y-2">
							{missingBooks.map((book) => {
								const progress = transfers[book.docId];
								const total = progress?.totalBytes || book.missingBytes || book.totalBytes || 0;
								const done = progress?.transferredBytes || 0;
								const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
								const speedMbps =
									progress?.speedBytesPerSec && progress.speedBytesPerSec > 0
										? (progress.speedBytesPerSec / (1024 * 1024)).toFixed(2)
										: null;
								return (
									<div key={`${book.peerKeyId}:${book.docId}`} className="rounded-lg border border-border p-2.5 text-xs">
										<div className="flex items-center justify-between gap-2">
											<div className="min-w-0">
												<div className="truncate font-medium">{book.title || book.docId}</div>
												<div className="text-[11px] text-muted-foreground">
													来自 {book.peerName || book.peerKeyId} · 缺失体积 {formatBytes(book.missingBytes ?? book.totalBytes ?? 0)}
												</div>
											</div>
											{progress?.status === "completed" ? (
												<span className="inline-flex items-center gap-1 text-[11px] text-emerald-600">
													<CheckCircle2Icon className="size-3.5" />
													已完成
												</span>
											) : (
												<Button
													type="button"
													size="xs"
													variant="outline"
													disabled={progress?.status === "running"}
													onClick={() => void handleReceiveBook(book)}
												>
													{progress?.status === "running" ? (
														<Loader2Icon className="mr-1 size-3 animate-spin" />
													) : (
														<DownloadIcon className="mr-1 size-3" />
													)}
													接收
												</Button>
											)}
										</div>
										{progress && (
											<div className="mt-2 space-y-1">
												<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
													<div
														className="h-full bg-primary transition-all"
														style={{ width: `${pct}%` }}
													/>
												</div>
												<div className="flex justify-between text-[10px] text-muted-foreground">
													<span>
														{formatBytes(done)} / {formatBytes(total)} ({pct}%)
													</span>
													<span>{speedMbps ? `${speedMbps} MB/s` : progress.status === "failed" ? progress.error || "传输失败" : "传输中..."}</span>
												</div>
											</div>
										)}
									</div>
								);
							})}
						</div>
					)}
				</div>

				{/* 离线迁移包导入（保留本地文件迁移能力） */}
				<div className="mt-5 flex items-center justify-between border-t border-border pt-3 text-xs">
					<span className="text-muted-foreground">离线迁移包导入（.zip）</span>
					<div>
						<input
							ref={bundleInputRef}
							type="file"
							accept=".zip"
							className="hidden"
							onChange={(e) => {
								const file = e.target.files?.[0];
								if (file) void handleBundleImport(file);
								e.target.value = "";
							}}
						/>
						<Button
							type="button"
							size="xs"
							variant="ghost"
							disabled={busy === "import"}
							onClick={() => bundleInputRef.current?.click()}
						>
							{busy === "import" ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : <UploadIcon className="mr-1 size-3" />}
							选择迁移包
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
