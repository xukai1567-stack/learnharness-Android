"use client";

import { useCallback, useEffect, useState } from "react";
import { HardDriveIcon, Loader2Icon, Trash2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DocumentParseStatus } from "@/src/core";

interface StorageTotals {
	originals: number;
	parsed: number;
	temp: number;
	renderCache: number;
	database: number;
	total: number;
}

interface DocumentStorageItem {
	docId: string;
	title: string;
	parseStatus: DocumentParseStatus;
	originalBytes: number;
	parsedBytes: number;
	renderCacheBytes: number;
	originalAvailable: boolean;
}

interface StorageStats {
	totals: StorageTotals;
	freeBytes: number | null;
	documents: DocumentStorageItem[];
	parsedOriginalCount: number;
	parsedOriginalBytes: number;
}

export interface StorageDialogProps {
	open: boolean;
	onClose: () => void;
	onChanged: () => void;
	onError: (msg: string) => void;
	onSuccess: (msg: string) => void;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function StorageDialog({ open, onClose, onChanged, onError, onSuccess }: StorageDialogProps) {
	const [stats, setStats] = useState<StorageStats | null>(null);
	const [loading, setLoading] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [confirmPurgeAll, setConfirmPurgeAll] = useState(false);

	const loadStats = useCallback(async () => {
		setLoading(true);
		try {
			const res = await fetch("/api/library/storage", { cache: "no-store" });
			if (!res.ok) {
				const err = (await res.json().catch(() => ({}))) as { error?: string };
				onError(err.error || `获取存储信息失败 (HTTP ${res.status})`);
				return;
			}
			const data = (await res.json()) as { storage: StorageStats };
			setStats(data.storage);
		} catch (e) {
			onError(e instanceof Error ? e.message : "获取存储信息失败");
		} finally {
			setLoading(false);
		}
	}, [onError]);

	useEffect(() => {
		if (open) {
			setConfirmPurgeAll(false);
			void loadStats();
		}
	}, [open, loadStats]);

	if (!open) return null;

	const runCleanup = async (
		payload:
			| { action: "temp" }
			| { action: "purge_parsed_originals"; docId?: string }
			| { action: "parsed" | "original"; docId: string },
		key: string,
		label: string,
	) => {
		setBusyKey(key);
		try {
			const res = await fetch("/api/library/storage/cleanup", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				freedBytes?: number;
				purgedCount?: number;
				summary?: StorageStats;
				storage?: StorageStats;
			};
			if (!res.ok) {
				onError(data.error || `${label}失败 (HTTP ${res.status})`);
				return;
			}
			const nextStorage = data.summary ?? data.storage;
			if (nextStorage) setStats(nextStorage);
			if (payload.action === "purge_parsed_originals" && !payload.docId) {
				const count = data.purgedCount ?? 0;
				onSuccess(`已清理 ${count} 本教材原 PDF，释放 ${formatBytes(data.freedBytes ?? 0)}`);
				setConfirmPurgeAll(false);
			} else {
				onSuccess(`${label}完成，释放 ${formatBytes(data.freedBytes ?? 0)}`);
			}
			onChanged();
		} catch (e) {
			onError(e instanceof Error ? e.message : `${label}失败`);
		} finally {
			setBusyKey(null);
		}
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
			<div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg border border-border bg-background shadow-xl">
				<div className="flex items-center justify-between border-b border-border px-4 py-3">
					<div className="flex items-center gap-2 text-sm font-semibold">
						<HardDriveIcon className="size-4" /> 资料库存储管理
					</div>
					<button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-accent">
						<XIcon className="size-4" />
					</button>
				</div>

				<div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
					{loading && !stats ? (
						<div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
							<Loader2Icon className="size-4 animate-spin" /> 正在统计占用空间…
						</div>
					) : stats ? (
						<>
							<div className="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-3">
								<div>
									<div className="text-[10px] text-muted-foreground">总占用</div>
									<div className="font-mono font-semibold text-foreground">{formatBytes(stats.totals.total)}</div>
								</div>
								<div>
									<div className="text-[10px] text-muted-foreground">原文件</div>
									<div className="font-mono text-foreground">{formatBytes(stats.totals.originals)}</div>
								</div>
								<div>
									<div className="text-[10px] text-muted-foreground">解析产物</div>
									<div className="font-mono text-foreground">{formatBytes(stats.totals.parsed)}</div>
								</div>
								<div>
									<div className="text-[10px] text-muted-foreground">临时 / 预览缓存</div>
									<div className="font-mono text-foreground">{formatBytes(stats.totals.temp + stats.totals.renderCache)}</div>
								</div>
								<div>
									<div className="text-[10px] text-muted-foreground">数据库</div>
									<div className="font-mono text-foreground">{formatBytes(stats.totals.database)}</div>
								</div>
								<div>
									<div className="text-[10px] text-muted-foreground">设备剩余空间</div>
									<div className="font-mono text-foreground">
										{stats.freeBytes !== null ? formatBytes(stats.freeBytes) : "未知"}
									</div>
								</div>
							</div>

							<div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
								<div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
									<div className="min-w-0 space-y-1">
										<div className="font-semibold text-foreground">清理已解析教材的原 PDF</div>
										<p className="text-[11px] leading-relaxed text-muted-foreground">
											{stats.parsedOriginalCount > 0 ? (
												<>
													<span className="font-medium text-foreground">{stats.parsedOriginalCount} 本教材</span>
													，预计可释放{" "}
													<span className="font-mono font-medium text-foreground">
														{formatBytes(stats.parsedOriginalBytes)}
													</span>
													（保留 Markdown、章节、图表与全文索引）
												</>
											) : (
												<>暂无可清理的已解析原 PDF（保留 Markdown、章节、图表与全文索引）</>
											)}
										</p>
									</div>
									<div className="flex shrink-0 items-center gap-1.5">
										{confirmPurgeAll ? (
											<>
												<Button
													type="button"
													size="sm"
													variant="destructive"
													disabled={busyKey !== null || stats.parsedOriginalCount === 0}
													onClick={() =>
														void runCleanup(
															{ action: "purge_parsed_originals" },
															"purge_parsed_originals",
															"清理已解析教材原 PDF",
														)
													}
													className="h-7 whitespace-nowrap px-2.5 text-[11px]"
												>
													{busyKey === "purge_parsed_originals" ? (
														<Loader2Icon className="mr-1 size-3 animate-spin" />
													) : (
														<Trash2Icon className="mr-1 size-3" />
													)}
													确认清理
												</Button>
												<Button
													type="button"
													size="sm"
													variant="outline"
													disabled={busyKey !== null}
													onClick={() => setConfirmPurgeAll(false)}
													className="h-7 whitespace-nowrap px-2.5 text-[11px]"
												>
													取消
												</Button>
											</>
										) : (
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busyKey !== null || stats.parsedOriginalCount === 0}
												onClick={() => setConfirmPurgeAll(true)}
												className="h-7 whitespace-nowrap border-amber-500/50 px-2.5 text-[11px] text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
											>
												<Trash2Icon className="mr-1 size-3" /> 一键清理原 PDF
											</Button>
										)}
									</div>
								</div>
							</div>

							<div className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-3 py-2">
								<span className="text-muted-foreground">清理失败任务临时文件与原页预览缓存</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busyKey !== null}
									onClick={() => void runCleanup({ action: "temp" }, "temp", "清理临时与缓存")}
									className="h-7 shrink-0 whitespace-nowrap px-2.5 text-[11px]"
								>
									<Trash2Icon className="mr-1 size-3" /> 清理临时文件
								</Button>
							</div>

							<div className="space-y-2">
								<div className="font-medium text-foreground">各教材占用明细 ({stats.documents.length})</div>
								{stats.documents.length === 0 ? (
									<p className="py-4 text-center text-muted-foreground">暂无教材记录。</p>
								) : (
									<ul className="space-y-2">
										{stats.documents.map((doc) => (
											<li key={doc.docId} className="rounded-md border border-border/70 p-2.5">
												<div className="flex items-center justify-between gap-2">
													<span className="truncate font-medium text-foreground">{doc.title}</span>
													<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
														{formatBytes(doc.originalBytes + doc.parsedBytes + doc.renderCacheBytes)}
													</span>
												</div>
												<div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted-foreground">
													<span>
														原文件 {doc.originalAvailable ? formatBytes(doc.originalBytes) : "已清理"} · 解析 {formatBytes(doc.parsedBytes)}
													</span>
													<div className="flex items-center gap-1.5">
														<Button
															type="button"
															size="sm"
															variant="outline"
															disabled={busyKey !== null || !doc.originalAvailable || doc.parsedBytes === 0}
															onClick={() => {
																if (!window.confirm(`确定清理《${doc.title}》的解析缓存吗？将保留原文件，后续可随时重新解析。`)) return;
																void runCleanup({ action: "parsed", docId: doc.docId }, `parsed:${doc.docId}`, "清理解析缓存");
															}}
															className="h-6 px-2 text-[10px]"
														>
															清理解析缓存
														</Button>
														<Button
															type="button"
															size="sm"
															variant="outline"
															disabled={busyKey !== null || doc.parseStatus !== "parsed" || !doc.originalAvailable}
															onClick={() => {
																if (!window.confirm(`确定删除《${doc.title}》的原文件吗？删除后将保留解析图文，但无法对照原页或重新解析；且数据库丢失时无法从磁盘自动恢复。`)) return;
																void runCleanup({ action: "original", docId: doc.docId }, `orig:${doc.docId}`, "删除原文件");
															}}
															className="h-6 px-2 text-[10px] text-destructive hover:text-destructive"
														>
															删除原文件
														</Button>
													</div>
												</div>
											</li>
										))}
									</ul>
								)}
							</div>
						</>
					) : null}
				</div>
			</div>
		</div>
	);
}
