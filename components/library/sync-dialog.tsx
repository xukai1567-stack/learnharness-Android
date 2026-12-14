"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon, QrCodeIcon, ScanLineIcon, UploadIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type SyncModeClient = "off" | "lan_only";

interface LanPeerClient {
	peerKeyId: string;
	deviceName: string;
	fingerprint: string;
	paused: boolean;
	revokedAt: string | null;
}

declare global {
	interface Window {
		lhAndroidLanShowQr?: () => Promise<string | null>;
		lhAndroidLanScanQr?: () => Promise<string | null>;
		lhAndroidLanPeerAction?: (action: "pause" | "resume" | "revoke", peerKeyId: string) => void;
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

export function SyncDialog({
	open,
	uploadChunked,
	onClose,
	onChanged,
	onError,
	onSuccess,
}: SyncDialogProps) {
	const [busy, setBusy] = useState<"import" | "qr" | "scan" | null>(null);
	const [syncMode, setSyncMode] = useState<SyncModeClient>("off");
	const [lanPeers, setLanPeers] = useState<LanPeerClient[]>([]);
	const [showManualPair, setShowManualPair] = useState(false);
	const [generatedQrJson, setGeneratedQrJson] = useState<string | null>(null);
	const [pairInput, setPairInput] = useState("");
	const bundleInputRef = useRef<HTMLInputElement>(null);

	const loadLanAndMode = useCallback(async () => {
		try {
			const [modeRes, peersRes] = await Promise.all([
				fetch("/api/sync/mode", { cache: "no-store" }),
				fetch("/api/lan/peers", { cache: "no-store" }),
			]);
			if (modeRes.ok) {
				const modeData = (await modeRes.json().catch(() => null)) as { mode?: string } | null;
				if (modeData?.mode === "lan_only" || modeData?.mode === "off") {
					setSyncMode(modeData.mode);
				}
			}
			if (peersRes.ok) {
				const peersData = (await peersRes.json().catch(() => null)) as { peers?: LanPeerClient[] } | null;
				if (Array.isArray(peersData?.peers)) setLanPeers(peersData.peers);
			}
		} catch {
			// Ignore transient error.
		}
	}, []);

	useEffect(() => {
		if (open) {
			void loadLanAndMode();
		}
	}, [open, loadLanAndMode]);

	if (!open) return null;

	const handleToggleLanSync = async (target: SyncModeClient) => {
		try {
			const res = await fetch("/api/sync/mode", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: target }),
			});
			if (!res.ok) throw new Error("切换局域网同步状态失败");
			setSyncMode(target);
			onSuccess(target === "lan_only" ? "已开启局域网自动接续同步" : "已关闭局域网同步");
			onChanged();
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	};

	const submitPairingJson = async (rawJson: string) => {
		const parsed = JSON.parse(rawJson.trim()) as {
			peerKeyId?: string;
			deviceName?: string;
			fingerprint?: string;
		};
		const peerKeyId = parsed.peerKeyId?.trim();
		const fingerprint = (parsed.fingerprint || peerKeyId)?.trim();
		if (!peerKeyId || !fingerprint) {
			throw new Error("配对码缺少 peerKeyId");
		}
		const res = await fetch("/api/lan/pair", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				peerKeyId,
				deviceName: parsed.deviceName || "Android Device",
				fingerprint,
			}),
		});
		if (!res.ok) throw new Error("配对失败");
		setSyncMode("lan_only");
		setPairInput("");
		setShowManualPair(false);
		await loadLanAndMode();
		onSuccess(`已配对设备：${parsed.deviceName || peerKeyId.slice(0, 8)}`);
		onChanged();
	};

	const handleShowQr = async () => {
		if (typeof window === "undefined" || typeof window.lhAndroidLanShowQr !== "function") {
			setShowManualPair(true);
			onError("当前非 Android 客户端环境，请使用下方手动配对码");
			return;
		}
		setBusy("qr");
		try {
			const payload = await window.lhAndroidLanShowQr();
			if (payload) setGeneratedQrJson(payload);
		} catch (err) {
			onError(err instanceof Error ? err.message : "展示配对二维码失败");
		} finally {
			setBusy(null);
		}
	};

	const handleScanQr = async () => {
		if (typeof window === "undefined" || typeof window.lhAndroidLanScanQr !== "function") {
			setShowManualPair(true);
			onError("当前非 Android 客户端环境，请使用下方手动粘贴配对码");
			return;
		}
		setBusy("scan");
		try {
			const scannedJson = await window.lhAndroidLanScanQr();
			if (!scannedJson) return; // 用户取消扫码
			await submitPairingJson(scannedJson);
		} catch (err) {
			onError(err instanceof Error ? err.message : "扫码配对失败");
		} finally {
			setBusy(null);
		}
	};

	const handleManualPairSubmit = async () => {
		if (!pairInput.trim()) return;
		try {
			await submitPairingJson(pairInput);
		} catch (err) {
			onError(err instanceof Error ? err.message : "配对 JSON 格式无效");
		}
	};

	const handlePeerAction = async (peerKeyId: string, action: "pause" | "resume" | "revoke") => {
		try {
			const res = await fetch("/api/lan/peers", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ peerKeyId, action }),
			});
			if (!res.ok) throw new Error("设备操作失败");
			window.lhAndroidLanPeerAction?.(action, peerKeyId);
			await loadLanAndMode();
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		}
	};

	const handleImportBundle = async (file: File) => {
		setBusy("import");
		try {
			let res: Response;
			if (file.size > 8 * 1024 * 1024) {
				const savedPath = await uploadChunked(file);
				res = await fetch("/api/library/bundles/import", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ path: savedPath }),
				});
			} else {
				const form = new FormData();
				form.append("file", file);
				res = await fetch("/api/library/bundles/import", { method: "POST", body: form });
			}
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				status?: string;
				document?: { title: string };
			};
			if (!res.ok) {
				onError(data.error || `导入迁移包失败 (HTTP ${res.status})`);
				return;
			}
			const label = data.status === "skipped" ? "已存在，已跳过" : data.status === "upgraded" ? "已补充解析缓存" : "导入成功";
			onSuccess(`《${data.document?.title ?? file.name}》${label}`);
			onChanged();
		} catch (e) {
			onError(e instanceof Error ? e.message : "导入迁移包失败");
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
			<div className="lh-glass-dialog flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
				<div className="flex items-center justify-between border-b border-border px-4 py-3">
					<div className="flex items-center gap-2 text-sm font-semibold text-foreground">
						<QrCodeIcon className="size-4 text-primary" />
						局域网扫码配对与迁移
					</div>
					<button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-muted">
						<XIcon className="size-4" />
					</button>
				</div>

				<div className="space-y-4 overflow-y-auto p-4 text-xs">
					<section className="space-y-3 rounded-md border border-border p-3">
						<div className="flex items-center justify-between gap-2">
							<div className="font-medium text-foreground">1. 局域网扫码配对同步</div>
							<div className="flex items-center gap-1">
								<Button
									type="button"
									size="sm"
									variant={syncMode === "lan_only" ? "default" : "outline"}
									className="h-6 px-2 text-[11px]"
									onClick={() => void handleToggleLanSync("lan_only")}
								>
									已开启
								</Button>
								<Button
									type="button"
									size="sm"
									variant={syncMode === "off" ? "default" : "outline"}
									className="h-6 px-2 text-[11px]"
									onClick={() => void handleToggleLanSync("off")}
								>
									已关闭
								</Button>
							</div>
						</div>

						<p className="text-[11px] text-muted-foreground">
							同一 Wi-Fi 或手机热点下，一端点击「展示配对二维码」，另一端点击「扫码配对」即可自动接续阅读进度与按需直传教材。
						</p>

						<div className="flex flex-wrap items-center gap-2">
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="h-8 text-xs"
								disabled={busy !== null}
								onClick={() => void handleShowQr()}
							>
								{busy === "qr" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <QrCodeIcon className="mr-1.5 size-3.5" />}
								展示本机配对二维码
							</Button>
							<Button
								type="button"
								size="sm"
								className="h-8 text-xs"
								disabled={busy !== null}
								onClick={() => void handleScanQr()}
							>
								{busy === "scan" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <ScanLineIcon className="mr-1.5 size-3.5" />}
								扫码配对
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="h-8 text-[11px] text-muted-foreground"
								onClick={() => setShowManualPair((v) => !v)}
							>
								{showManualPair ? "收起手动配对" : "手动粘贴配对码"}
							</Button>
						</div>

						{generatedQrJson && (
							<div className="space-y-1 rounded-md border border-border bg-muted/30 p-2 text-[11px]">
								<div className="text-muted-foreground">本机配对码（120 秒有效，也可直接复制）：</div>
								<div className="break-all font-mono text-[10px] text-foreground">{generatedQrJson}</div>
							</div>
						)}

						{showManualPair && (
							<div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5 text-[11px]">
								<div className="text-muted-foreground">
									粘贴对方设备的配对码 JSON：
								</div>
								<div className="flex items-center gap-2">
									<Input
										value={pairInput}
										onChange={(e) => setPairInput(e.target.value)}
										placeholder='{"peerKeyId":"...","deviceName":"Phone",...}'
										className="h-7 text-[11px]"
									/>
									<Button type="button" size="sm" className="h-7 text-[11px]" onClick={() => void handleManualPairSubmit()}>
										配对
									</Button>
								</div>
							</div>
						)}

						{lanPeers.length > 0 && (
							<div className="space-y-1.5">
								<div className="text-[11px] font-medium text-muted-foreground">已配对设备</div>
								{lanPeers.map((peer) => (
									<div
										key={peer.peerKeyId}
										className="flex items-center justify-between gap-2 rounded border border-border px-2 py-1 text-[11px]"
									>
										<div className="min-w-0 truncate">
											<span className="font-medium text-foreground">{peer.deviceName}</span>
											<span className="ml-1.5 text-muted-foreground">
												({peer.revokedAt ? "已撤销" : peer.paused ? "已暂停" : "已连接"})
											</span>
										</div>
										{!peer.revokedAt && (
											<div className="flex shrink-0 items-center gap-1">
												<Button
													type="button"
													size="sm"
													variant="outline"
													className="h-6 px-2 text-[10px]"
													onClick={() =>
														void handlePeerAction(peer.peerKeyId, peer.paused ? "resume" : "pause")
													}
												>
													{peer.paused ? "恢复" : "暂停"}
												</Button>
												<Button
													type="button"
													size="sm"
													variant="outline"
													className="h-6 px-2 text-[10px] text-destructive"
													onClick={() => void handlePeerAction(peer.peerKeyId, "revoke")}
												>
													撤销
												</Button>
											</div>
										)}
									</div>
								))}
							</div>
						)}
					</section>

					<section className="space-y-2 rounded-md border border-border p-3">
						<div className="font-medium text-foreground">2. 离线迁移包（.lhdoc.zip）</div>
						<p className="text-[11px] text-muted-foreground">
							在教材详情右上角「··· → 导出迁移包 (.lhdoc.zip)」可打包原书与 MinerU 解析结果；在另一台设备导入后直接可用。
						</p>
						<input
							ref={bundleInputRef}
							type="file"
							accept=".zip,.lhdoc.zip"
							className="hidden"
							onChange={(e) => {
								const f = e.target.files?.[0];
								if (f) void handleImportBundle(f);
								e.target.value = "";
							}}
						/>
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy !== null}
							onClick={() => bundleInputRef.current?.click()}
							className="h-8 text-xs"
						>
							{busy === "import" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <UploadIcon className="mr-1.5 size-3.5" />}
							导入迁移包 (.lhdoc.zip)
						</Button>
					</section>
				</div>
			</div>
		</div>
	);
}
