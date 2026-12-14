"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangleIcon, CheckCircle2Icon, CloudIcon, Loader2Icon, RefreshCwIcon, SmartphoneIcon, UploadIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface WebDavSettingsClient {
	baseUrl: string;
	remotePath: string;
	username: string;
	lastSyncAt: string | null;
}

interface SyncReportClient {
	pushed: number;
	pulled: number;
	skipped: number;
	examsSynced?: number;
	zhCacheSynced?: number;
	errors: string[];
	warnings?: string[];
	syncedAt: string;
}

interface HandoffStatusClient {
	deviceId: string;
	deviceLabel: string;
	pendingOutboxCount: number;
	lastCheckedAt: string | null;
	pushedEvents?: number;
	pulledEvents?: number;
	errors?: string[];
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
	const [baseUrl, setBaseUrl] = useState("");
	const [remotePath, setRemotePath] = useState("/LearnHarnessLibrary");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [hasPassword, setHasPassword] = useState(false);
	const [clearPassword, setClearPassword] = useState(false);
	const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
	const [busy, setBusy] = useState<"load" | "test" | "save" | "sync" | "handoff" | "import" | null>(null);
	const [report, setReport] = useState<SyncReportClient | null>(null);
	const [handoffStatus, setHandoffStatus] = useState<HandoffStatusClient | null>(null);
	const bundleInputRef = useRef<HTMLInputElement>(null);

	const loadHandoffStatus = useCallback(async () => {
		try {
			const res = await fetch("/api/sync/handoff", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json().catch(() => null)) as HandoffStatusClient | null;
			if (data && typeof data.deviceId === "string") {
				setHandoffStatus(data);
			}
		} catch {
			// Ignore transient error.
		}
	}, []);

	const loadConfig = useCallback(async () => {
		setBusy("load");
		try {
			const res = await fetch("/api/library/sync/webdav", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { settings: WebDavSettingsClient; hasPassword: boolean };
			setBaseUrl(data.settings.baseUrl);
			setRemotePath(data.settings.remotePath);
			setUsername(data.settings.username);
			setLastSyncAt(data.settings.lastSyncAt);
			setHasPassword(data.hasPassword);
			setPassword("");
			setClearPassword(false);
		} finally {
			setBusy(null);
		}
	}, []);

	useEffect(() => {
		if (open) {
			void loadConfig();
			void loadHandoffStatus();
		}
	}, [open, loadConfig, loadHandoffStatus]);

	if (!open) return null;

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

	const handleSave = async (): Promise<boolean> => {
		setBusy("save");
		try {
			const res = await fetch("/api/library/sync/webdav", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					baseUrl,
					remotePath,
					username,
					password: password || undefined,
					clearPassword,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				settings?: WebDavSettingsClient;
				hasPassword?: boolean;
			};
			if (!res.ok) {
				onError(data.error || "保存 WebDAV 配置失败");
				return false;
			}
			if (data.settings) setLastSyncAt(data.settings.lastSyncAt);
			setHasPassword(Boolean(data.hasPassword));
			setPassword("");
			setClearPassword(false);
			onSuccess("WebDAV 配置已保存");
			return true;
		} catch (e) {
			onError(e instanceof Error ? e.message : "保存 WebDAV 配置失败");
			return false;
		} finally {
			setBusy(null);
		}
	};

	const handleTest = async () => {
		setBusy("test");
		try {
			const res = await fetch("/api/library/sync/webdav/test", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ baseUrl, remotePath, username, password: password || undefined }),
			});
			const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
			if (!res.ok) {
				onError(data.error || "WebDAV 连接测试失败");
				return;
			}
			onSuccess(data.message || "连接成功");
		} catch (e) {
			onError(e instanceof Error ? e.message : "WebDAV 连接测试失败");
		} finally {
			setBusy(null);
		}
	};

	const handleHandoffSync = async () => {
		setBusy("handoff");
		try {
			const res = await fetch("/api/sync/handoff", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "sync", direction: "both" }),
			});
			const data = (await res.json().catch(() => ({}))) as HandoffStatusClient & { error?: string };
			if (typeof data.deviceId === "string") {
				setHandoffStatus(data);
			}
			if (!res.ok || (data.errors && data.errors.length > 0)) {
				const detail =
					data.errors && data.errors.length > 0
						? data.errors.join("；")
						: data.error || `学习进度同步失败 (HTTP ${res.status})`;
				onError(`学习进度同步失败：${detail}`);
				return;
			}
			onSuccess(
				`学习进度已同步：上传 ${data.pushedEvents ?? 0} 条，拉取 ${data.pulledEvents ?? 0} 条`,
			);
			onChanged();
		} catch (e) {
			onError(e instanceof Error ? e.message : "学习进度同步失败");
		} finally {
			setBusy(null);
		}
	};

	const handleSync = async () => {
		const savedOk = await handleSave();
		if (!savedOk) return;
		setBusy("sync");
		try {
			const res = await fetch("/api/library/sync/webdav/run", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ direction: "both" }),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				report?: SyncReportClient;
				settings?: WebDavSettingsClient;
			};
			if (!res.ok) {
				onError(data.error || "WebDAV 同步失败");
				return;
			}
			if (data.report) setReport(data.report);
			if (data.settings) setLastSyncAt(data.settings.lastSyncAt);
			if (data.report?.errors && data.report.errors.length > 0) {
				onError(`同步部分失败：${data.report.errors.join("；")}`);
			} else {
				onSuccess(`同步完成：推送 ${data.report?.pushed ?? 0}，拉取 ${data.report?.pulled ?? 0}，跳过 ${data.report?.skipped ?? 0}`);
			}
			onChanged();
		} catch (e) {
			onError(e instanceof Error ? e.message : "WebDAV 同步失败");
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
			<div className="flex max-h-[88vh] w-full max-w-lg flex-col rounded-lg border border-border bg-background shadow-xl">
				<div className="flex items-center justify-between border-b border-border px-4 py-3">
					<div className="flex items-center gap-2 text-sm font-semibold">
						<CloudIcon className="size-4" /> 跨设备同步与迁移
					</div>
					<button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-accent">
						<XIcon className="size-4" />
					</button>
				</div>

				<div className="flex-1 space-y-5 overflow-y-auto p-4 text-xs">
					<section className="space-y-2 rounded-md border border-border p-3">
						<div className="font-medium text-foreground">1. 离线迁移包（.lhdoc.zip）</div>
						<p className="text-[11px] text-muted-foreground">
							在教材详情右上角「··· → 导出迁移包 (.lhdoc.zip)」可打包原书与 MinerU 解析结果；在另一台设备导入后直接可用，不重复消耗解析额度。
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
							导入 .lhdoc.zip
						</Button>
					</section>

					<section className="space-y-3 rounded-md border border-border p-3">
						<div className="flex items-center justify-between">
							<span className="font-medium text-foreground">2. WebDAV 增量同步（坚果云 / Alist / Nextcloud）</span>
							{lastSyncAt && (
								<span className="text-[10px] text-muted-foreground">
									上次成功同步：{new Date(lastSyncAt).toLocaleString()}
								</span>
							)}
						</div>

						<div className="space-y-2">
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">服务器地址</label>
								<Input
									value={baseUrl}
									onChange={(e) => setBaseUrl(e.target.value)}
									placeholder="https://dav.jianguoyun.com/dav"
									className="h-8 text-xs"
								/>
							</div>
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">远端目录</label>
								<Input
									value={remotePath}
									onChange={(e) => setRemotePath(e.target.value)}
									placeholder="/LearnHarnessLibrary"
									className="h-8 text-xs"
								/>
							</div>
							<div className="grid grid-cols-2 gap-2">
								<div>
									<label className="mb-1 block text-[11px] text-muted-foreground">用户名</label>
									<Input
										value={username}
										onChange={(e) => setUsername(e.target.value)}
										placeholder="账号"
										className="h-8 text-xs"
									/>
								</div>
								<div>
									<label className="mb-1 block text-[11px] text-muted-foreground">应用密码</label>
									<Input
										type="password"
										value={password}
										onChange={(e) => { setPassword(e.target.value); setClearPassword(false); }}
										placeholder={hasPassword ? "已保存，留空保持不变" : "输入 WebDAV 密码"}
										className="h-8 text-xs"
									/>
								</div>
							</div>
							{hasPassword && (
								<label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
									<input
										type="checkbox"
										checked={clearPassword}
										onChange={(e) => setClearPassword(e.target.checked)}
									/>
									清除已保存密码
								</label>
							)}
						</div>

						<div className="flex flex-wrap items-center gap-2 pt-1">
							<Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void handleTest()} className="h-8 text-xs">
								测试连接
							</Button>
							<Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void handleSave()} className="h-8 text-xs">
								保存配置
							</Button>
							<Button type="button" size="sm" disabled={busy !== null} onClick={() => void handleSync()} className="h-8 text-xs">
								{busy === "sync" ? <Loader2Icon className="mr-1.5 size-3.5 animate-spin" /> : <RefreshCwIcon className="mr-1.5 size-3.5" />}
								双向同步（推送 + 拉取）
							</Button>
						</div>

						<div className="rounded-md border border-border/80 bg-muted/30 p-2.5 space-y-2">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-1.5 font-medium text-foreground">
									<SmartphoneIcon className="size-3.5 text-primary" />
									<span>Sync 2.0 学习进度与跨设备接力</span>
								</div>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busy !== null}
									onClick={() => void handleHandoffSync()}
									className="h-7 px-2.5 text-[11px]"
								>
									{busy === "handoff" ? (
										<Loader2Icon className="mr-1.5 size-3 animate-spin" />
									) : (
										<RefreshCwIcon className="mr-1.5 size-3" />
									)}
									立即同步学习进度
								</Button>
							</div>
							<div className="grid grid-cols-1 gap-1 text-[11px] text-muted-foreground sm:grid-cols-3">
								<div className="truncate">
									设备 ID：
									<span className="font-mono text-foreground" title={handoffStatus?.deviceId ?? ""}>
										{handoffStatus?.deviceId
											? handoffStatus.deviceId.slice(0, 12)
											: "—"}
									</span>
								</div>
								<div>
									待上传：
									<span className="font-mono font-medium text-foreground">
										{handoffStatus ? `${handoffStatus.pendingOutboxCount} 条` : "—"}
									</span>
								</div>
								<div className="truncate">
									上次检查：
									<span className="text-foreground">
										{handoffStatus?.lastCheckedAt
											? new Date(handoffStatus.lastCheckedAt).toLocaleString()
											: "尚未检查"}
									</span>
								</div>
							</div>
						</div>

						{report && (() => {
							const hasErrors = report.errors.length > 0;
							const hasPartialProgress =
								report.pushed > 0 ||
								report.pulled > 0 ||
								(report.examsSynced ?? 0) > 0 ||
								(report.zhCacheSynced ?? 0) > 0;
							return (
								<div
									className={`rounded border p-2.5 text-[11px] ${
										hasErrors
											? "border-destructive/40 bg-destructive/5 text-foreground"
											: "border-border bg-muted/40 text-muted-foreground"
									}`}
								>
									<div className="flex items-center justify-between gap-2">
										<div
											className={`flex items-center gap-1.5 font-medium ${
												hasErrors ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"
											}`}
										>
											{hasErrors ? (
												<AlertTriangleIcon className="size-3.5 shrink-0" />
											) : (
												<CheckCircle2Icon className="size-3.5 shrink-0" />
											)}
											<span>
												{hasErrors
													? `${hasPartialProgress ? "同步部分失败" : "同步失败"}（${report.errors.length} 项错误）`
													: "同步完成"}
											</span>
										</div>
										<span className="text-[10px] text-muted-foreground">
											{hasErrors ? "本次尝试：" : "完成时间："}
											{new Date(report.syncedAt).toLocaleString()}
										</span>
									</div>
									<div className="mt-1 text-muted-foreground">
										推送 {report.pushed} 本 · 拉取 {report.pulled} 本 · 跳过 {report.skipped} 本
										{typeof report.examsSynced === "number" ? ` · 考试 ${report.examsSynced} 场` : ""}
										{typeof report.zhCacheSynced === "number" ? ` · 汉化缓存 ${report.zhCacheSynced} 条` : ""}
									</div>
									{report.warnings && report.warnings.length > 0 && (
										<div className="mt-1.5 space-y-0.5 text-amber-600 dark:text-amber-400">
											<div className="font-medium">警告（{report.warnings.length}）：</div>
											<ul className="list-disc space-y-0.5 pl-4">
												{report.warnings.map((w, idx) => (
													<li key={idx}>{w}</li>
												))}
											</ul>
										</div>
									)}
									{hasErrors && (
										<>
											<div className="mt-1.5 space-y-0.5 text-destructive">
												<div className="font-medium">错误详情（{report.errors.length}）：</div>
												<ul className="list-disc space-y-0.5 pl-4">
													{report.errors.map((err, idx) => (
														<li key={idx}>{err}</li>
													))}
												</ul>
											</div>
											<div className="mt-2">
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={busy !== null}
													onClick={() => void handleSync()}
													className="h-7 text-[11px]"
												>
													{busy === "sync" ? (
														<Loader2Icon className="mr-1.5 size-3 animate-spin" />
													) : (
														<RefreshCwIcon className="mr-1.5 size-3" />
													)}
													重试同步
												</Button>
											</div>
										</>
									)}
								</div>
							);
						})()}
					</section>
				</div>
			</div>
		</div>
	);
}
