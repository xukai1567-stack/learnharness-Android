"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
	AlertTriangleIcon,
	ArrowRightIcon,
	BookOpenIcon,
	CloudUploadIcon,
	ImageIcon,
	Loader2Icon,
	RefreshCwIcon,
	SmartphoneIcon,
	XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { NotionIconBadge } from "@/components/ui/notion-icons";
import type { QdvlHandoffSuggestion } from "@/src/core";

export type HandoffSuggestion = QdvlHandoffSuggestion;

declare global {
	interface Window {
		lhAndroidSyncExams?: () => void;
	}
}

interface HandoffStatusResponse {
	ok?: boolean;
	deviceId?: string;
	deviceLabel?: string;
	pendingOutboxCount?: number;
	suggestions?: HandoffSuggestion[];
	lastCheckedAt?: string | null;
	errors?: string[];
}

export interface HandoffBannerProps {
	compact?: boolean;
	courseId?: string;
	hasUnsavedDraft?: boolean;
	isReading?: boolean;
	isOffline?: boolean;
	isCampusHotspotIsolated?: boolean;
	isMissingDoc?: boolean;
	onReceiveMissingDoc?: (suggestion: HandoffSuggestion) => void;
	className?: string;
}

const PULL_COOLDOWN_MS = 30_000;
const DISMISSED_STORAGE_KEY = "lh:sync:dismissed-handoffs";

function formatRelativeTime(iso: string): string {
	const ts = Date.parse(iso);
	if (Number.isNaN(ts)) return "刚刚";
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return "刚刚";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins} 分钟前`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours} 小时前`;
	const days = Math.floor(hours / 24);
	return `${days} 天前`;
}

function dismissKey(s: HandoffSuggestion): string {
	return `${s.id}:${s.updatedAt}`;
}

function readDismissedKeys(): Set<string> {
	try {
		const raw = sessionStorage.getItem(DISMISSED_STORAGE_KEY);
		if (!raw) return new Set();
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed)) {
			return new Set(parsed.filter((v): v is string => typeof v === "string"));
		}
	} catch {
		// Ignore storage errors.
	}
	return new Set();
}

function persistDismissedKeys(keys: Set<string>): void {
	try {
		sessionStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify([...keys].slice(-50)));
	} catch {
		// Ignore storage errors.
	}
}

export function HandoffBanner({
	compact = false,
	courseId,
	hasUnsavedDraft = false,
	isReading = false,
	isOffline = false,
	isCampusHotspotIsolated = false,
	isMissingDoc = false,
	onReceiveMissingDoc,
	className,
}: HandoffBannerProps) {
	const router = useRouter();
	const [suggestions, setSuggestions] = useState<HandoffSuggestion[]>([]);
	const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
	const [syncing, setSyncing] = useState(false);
	const [receivingDoc, setReceivingDoc] = useState(false);
	const [dismissed, setDismissed] = useState<Set<string>>(() => readDismissedKeys());
	const lastFetchAtRef = useRef<number>(0);
	const mountedRef = useRef(true);

	const applyResponse = useCallback((data: HandoffStatusResponse | null) => {
		if (!mountedRef.current || !data) return;
		if (Array.isArray(data.suggestions)) {
			setSuggestions(data.suggestions);
		}
		if (typeof data.pendingOutboxCount === "number") {
			setPendingOutboxCount(data.pendingOutboxCount);
		}
	}, []);

	const pullHandoff = useCallback(
		async (force = false) => {
			const now = Date.now();
			if (!force && lastFetchAtRef.current > 0 && now - lastFetchAtRef.current < PULL_COOLDOWN_MS) {
				return;
			}
			lastFetchAtRef.current = now;
			try {
				const lanRes = await fetch("/api/lan/sync", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				}).catch(() => null);
				if (lanRes?.ok) {
					const lanData = (await lanRes.json().catch(() => null)) as {
						appliedExams?: number;
						appliedExamTombstones?: number;
					} | null;
					if ((lanData?.appliedExams ?? 0) > 0 || (lanData?.appliedExamTombstones ?? 0) > 0) {
						window.lhAndroidSyncExams?.();
					}
				}
				const handoffRes = await fetch("/api/sync/handoff", { cache: "no-store" });
				if (!handoffRes.ok) return;
				const data = (await handoffRes.json().catch(() => null)) as HandoffStatusResponse | null;
				applyResponse(data);
			} catch {
				// Ignore transient network errors when offline.
			}
		},
		[applyResponse],
	);

	useEffect(() => {
		mountedRef.current = true;
		void pullHandoff(true);

		const onVisibilityChange = () => {
			if (document.visibilityState === "visible") {
				void pullHandoff(false);
			}
		};
		const onOnline = () => {
			void pullHandoff(false);
		};

		document.addEventListener("visibilitychange", onVisibilityChange);
		window.addEventListener("online", onOnline);
		return () => {
			mountedRef.current = false;
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("online", onOnline);
		};
	}, [pullHandoff]);

	const handleSyncNow = useCallback(async () => {
		if (syncing) return;
		setSyncing(true);
		try {
			const lanRes = await fetch("/api/lan/sync", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}).catch(() => null);
			if (lanRes?.ok) {
				const lanData = (await lanRes.json().catch(() => null)) as {
					appliedExams?: number;
					appliedExamTombstones?: number;
				} | null;
				if ((lanData?.appliedExams ?? 0) > 0 || (lanData?.appliedExamTombstones ?? 0) > 0) {
					window.lhAndroidSyncExams?.();
				}
			}
			const res = await fetch("/api/sync/handoff", { cache: "no-store" });
			const data = (await res.json().catch(() => null)) as HandoffStatusResponse | null;
			if (data) {
				lastFetchAtRef.current = Date.now();
				applyResponse(data);
			}
		} catch {
			// Keep pending count intact on network error.
		} finally {
			if (mountedRef.current) setSyncing(false);
		}
	}, [applyResponse, syncing]);

	const activeSuggestion = useMemo(() => {
		const visible = suggestions.filter((s) => !dismissed.has(dismissKey(s)));
		if (visible.length === 0) return null;
		if (courseId) {
			const matched = visible.find((s) => s.courseId === courseId);
			if (matched) return matched;
		}
		return visible[0] ?? null;
	}, [suggestions, dismissed, courseId]);

	const handleDismiss = useCallback((s: HandoffSuggestion) => {
		setDismissed((prev) => {
			const next = new Set(prev);
			next.add(dismissKey(s));
			persistDismissedKeys(next);
			return next;
		});
	}, []);

	const handleReceiveAndContinue = useCallback(
		async (s: HandoffSuggestion) => {
			if (!s.peerKeyId || !s.remoteDocId || receivingDoc) return;
			setReceivingDoc(true);
			try {
				const res = await fetch("/api/lan/transfer", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						peerKeyId: s.peerKeyId,
						docId: s.remoteDocId,
						explicitUserPull: true,
					}),
				});
				const data = (await res.json().catch(() => null)) as {
					localDocId?: string;
					courseId?: string;
				} | null;
				if (res.ok && data?.localDocId) {
					router.push(
						`/library?${data.courseId ? `courseId=${encodeURIComponent(data.courseId)}&` : ""}docId=${encodeURIComponent(data.localDocId)}&page=${s.targetPageNo || 1}`,
					);
				}
			} catch {
				// Ignore transient network errors.
			} finally {
				if (mountedRef.current) setReceivingDoc(false);
			}
		},
		[receivingDoc, router],
	);

	const handleContinue = useCallback(
		(s: HandoffSuggestion) => {
			if (!s.url) return;
			router.push(s.url);
		},
		[router],
	);

	// 当前正在阅读时不抢焦点
	if (isReading && !compact) {
		return null;
	}

	if (!activeSuggestion && pendingOutboxCount <= 0 && !isOffline && !isCampusHotspotIsolated) {
		return null;
	}

	const handoffHeadline = activeSuggestion
		? `继续 ${activeSuggestion.deviceLabel || "配对设备"} 上的《${activeSuggestion.title}》`
		: null;

	if (compact) {
		if (activeSuggestion) {
			const relTime = formatRelativeTime(activeSuggestion.updatedAt);
			return (
				<div
					role="region"
					aria-label="跨设备接力"
					className={cn(
						"lh-glass-menu pointer-events-auto inline-flex max-w-[min(calc(100vw-88px),420px)] items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-foreground shadow-sm",
						className,
					)}
				>
					<NotionIconBadge icon={SmartphoneIcon} tone="blue" size="xs" />
					<span className="truncate">
						<span className="text-muted-foreground">
							{activeSuggestion.deviceLabel} · {relTime} ·{" "}
						</span>
						<span data-lhzh-skip="" className="font-medium">
							{activeSuggestion.title}
						</span>
						{activeSuggestion.detail ? (
							<span className="text-muted-foreground"> · {activeSuggestion.detail}</span>
						) : null}
					</span>
					{activeSuggestion.conflict && (
						<span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
							<AlertTriangleIcon className="size-2.5" />
							分支冲突
						</span>
					)}
					{pendingOutboxCount > 0 && (
						<button
							type="button"
							disabled={syncing}
							onClick={() => void handleSyncNow()}
							title="立即同步待上传的学习进度"
							className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
						>
							{syncing ? (
								<Loader2Icon className="size-2.5 animate-spin" />
							) : (
								<CloudUploadIcon className="size-2.5" />
							)}
							待上传 {pendingOutboxCount}
						</button>
					)}
					<button
						type="button"
						onClick={() => handleContinue(activeSuggestion)}
						title={
							hasUnsavedDraft
								? "当前有未保存草稿，点击后将手动跳转继续"
								: `继续：${activeSuggestion.title}`
						}
						className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
					>
						继续
						<ArrowRightIcon className="size-3" />
					</button>
					<button
						type="button"
						aria-label="忽略接力提示"
						onClick={() => handleDismiss(activeSuggestion)}
						className="shrink-0 rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<XIcon className="size-3" />
					</button>
				</div>
			);
		}

		// Compact pending-outbox-only pill
		return (
			<button
				type="button"
				disabled={syncing}
				onClick={() => void handleSyncNow()}
				className={cn(
					"lh-glass-menu pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent/80 disabled:opacity-60",
					className,
				)}
			>
				{syncing ? (
					<NotionIconBadge icon={Loader2Icon} tone="blue" size="xs" iconClassName="animate-spin" />
				) : (
					<NotionIconBadge icon={CloudUploadIcon} tone="blue" size="xs" />
				)}
				<span className="whitespace-nowrap">待上传 {pendingOutboxCount} 条</span>
				<span className="whitespace-nowrap text-[11px] text-primary">立即同步</span>
			</button>
		);
	}

	// Standard banner card (e.g. Library top)
	return (
		<div className={cn("px-3 pt-2.5 sm:px-4", className)}>
			<div
				role="region"
				aria-label="跨设备接力与同步状态"
				className="lh-glass-menu flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/70 px-3.5 py-2.5 text-xs text-foreground"
			>
				{activeSuggestion ? (
					<div className="flex min-w-0 flex-1 items-center gap-2.5">
						<NotionIconBadge
							icon={activeSuggestion.kind === "qdvl" ? ImageIcon : BookOpenIcon}
							tone={activeSuggestion.kind === "qdvl" ? "violet" : "blue"}
							size="md"
						/>
						<div className="min-w-0 flex-1">
							{handoffHeadline && (
								<div className="truncate font-medium text-foreground">{handoffHeadline}</div>
							)}
							{isOffline && (
								<div className="text-[11px] text-amber-600 dark:text-amber-400">
									已保存在本机，等待另一台设备上线
								</div>
							)}
							{isCampusHotspotIsolated && (
								<div className="text-[11px] text-amber-600 dark:text-amber-400">
									校园网可能隔离设备间直连，可开启手机热点后重试
								</div>
							)}
							{activeSuggestion.missingDoc === true &&
								activeSuggestion.remoteDocId &&
								activeSuggestion.peerKeyId && (
									<div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
										<span>本地缺少该书籍</span>
										<button
											type="button"
											disabled={receivingDoc}
											onClick={() => void handleReceiveAndContinue(activeSuggestion)}
											className="inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
										>
											{receivingDoc && <Loader2Icon className="size-3 animate-spin" />}
											一键接收并续读
										</button>
									</div>
								)}
							{isMissingDoc &&
								!(
									activeSuggestion.missingDoc === true &&
									activeSuggestion.remoteDocId &&
									activeSuggestion.peerKeyId
								) &&
								activeSuggestion && (
									<div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
										<span>本地缺少该书籍</span>
										{onReceiveMissingDoc && (
											<button
												type="button"
												onClick={() => onReceiveMissingDoc(activeSuggestion)}
												className="rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:opacity-90"
											>
												一键接收
											</button>
										)}
									</div>
								)}
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
									<SmartphoneIcon className="size-3 shrink-0" />
									{activeSuggestion.deviceLabel} · {formatRelativeTime(activeSuggestion.updatedAt)}
								</span>
								{activeSuggestion.conflict && (
									<span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
										<AlertTriangleIcon className="size-2.5" />
										分支冲突
									</span>
								)}
								{hasUnsavedDraft && (
									<span className="rounded-full border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
										当前有未保存草稿
									</span>
								)}
							</div>
							<div className="mt-0.5 truncate text-xs font-medium text-foreground">
								<span data-lhzh-skip="">{activeSuggestion.title}</span>
								{activeSuggestion.detail ? (
									<span className="font-normal text-muted-foreground">
										{" "}
										· {activeSuggestion.detail}
									</span>
								) : null}
							</div>
						</div>
					</div>
				) : (
					<div className="flex min-w-0 flex-1 items-center gap-2.5 text-muted-foreground">
						<NotionIconBadge icon={CloudUploadIcon} tone="blue" size="md" />
						<span className="truncate">本机有 {pendingOutboxCount} 条学习进度待局域网同步</span>
					</div>
				)}

				<div className="flex shrink-0 items-center gap-2">
					{pendingOutboxCount > 0 && (
						<button
							type="button"
							disabled={syncing}
							onClick={() => void handleSyncNow()}
							className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border/80 bg-muted/50 px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
						>
							{syncing ? (
								<Loader2Icon className="size-3 animate-spin" />
							) : (
								<RefreshCwIcon className="size-3" />
							)}
							<span>待上传 {pendingOutboxCount} 条 · 立即同步</span>
						</button>
					)}

					{activeSuggestion && (
						<>
							<button
								type="button"
								onClick={() => handleContinue(activeSuggestion)}
								className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-3 text-[11px] font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90"
							>
								继续
								<ArrowRightIcon className="size-3" />
							</button>
							<button
								type="button"
								aria-label="关闭接力提示"
								onClick={() => handleDismiss(activeSuggestion)}
								className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<XIcon className="size-3.5" />
							</button>
						</>
					)}
				</div>
			</div>
		</div>
	);
}
