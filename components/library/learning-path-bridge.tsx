"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftIcon, BookOpenIcon, CheckCircle2Icon, Loader2Icon, RefreshCwIcon, SparklesIcon, SquareIcon, XIcon } from "lucide-react";
import {
	matchLibraryDocumentForAnchor,
	parseFormattedSourceAnchor,
	type LibraryDocMatchCandidate,
} from "@/src/core";
import { Button } from "@/components/ui/button";

interface BridgeIndexPayload {
	pluginInstalled: boolean;
	documents: LibraryDocMatchCandidate[];
	pathDocs: Record<string, string>;
}

interface HandoffContext {
	docId: string;
	docTitle: string;
	sourceId: string;
	sourceName: string;
	started: boolean;
	conversationId: string;
	architectError?: string;
}

interface ArchitectProgressSnapshot {
	status: string;
	error?: string;
	messageCount: number;
	partialText: string;
	lastAssistantText: string;
	savedPath: { id: string; title: string; nodeCount: number } | null;
}

const LP_VISIT_HISTORY_KEY = "lh:library:lp-visit-history";

function recordLearningPathVisit(entry: {
	pathId: string;
	nodeId?: string;
	docId?: string;
	courseId?: string;
}): void {
	if (!entry.pathId || typeof window === "undefined") return;
	try {
		const raw = localStorage.getItem(LP_VISIT_HISTORY_KEY);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		const list = Array.isArray(parsed)
			? parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
			: [];
		const next = list.filter(
			(item) => !(item.pathId === entry.pathId && (item.nodeId ?? "") === (entry.nodeId ?? "")),
		);
		next.unshift({
			pathId: entry.pathId,
			...(entry.nodeId ? { nodeId: entry.nodeId } : {}),
			...(entry.docId ? { docId: entry.docId } : {}),
			...(entry.courseId ? { courseId: entry.courseId } : {}),
			visitedAt: Date.now(),
		});
		localStorage.setItem(LP_VISIT_HISTORY_KEY, JSON.stringify(next.slice(0, 100)));
	} catch {
		// Ignore quota/storage errors.
	}
}

function readVisitFromElementOrUrl(target: EventTarget | null): { pathId?: string; nodeId?: string } {
	let pathId: string | undefined;
	let nodeId: string | undefined;

	if (target instanceof HTMLElement) {
		const pathEl = target.closest<HTMLElement>("[data-path-id]");
		const nodeEl = target.closest<HTMLElement>("[data-node-id]");
		if (pathEl?.dataset.pathId?.trim()) pathId = pathEl.dataset.pathId.trim();
		if (nodeEl?.dataset.nodeId?.trim()) nodeId = nodeEl.dataset.nodeId.trim();
		const link = target.closest<HTMLAnchorElement>("a[href]");
		if (link?.href) {
			try {
				const url = new URL(link.href, window.location.origin);
				const qPath = url.searchParams.get("pathId")?.trim();
				const qNode = url.searchParams.get("nodeId")?.trim();
				if (qPath) pathId = qPath;
				if (qNode) nodeId = qNode;
			} catch {
				// Ignore malformed hrefs.
			}
		}
	}

	if (typeof window !== "undefined") {
		const qs = new URLSearchParams(window.location.search);
		if (!pathId) pathId = qs.get("pathId")?.trim() || undefined;
		if (!nodeId) nodeId = qs.get("nodeId")?.trim() || undefined;
	}

	return { pathId, nodeId };
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	if (setter) setter.call(el, value);
	else el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function LearningPathLibraryBridge({
	containerRef,
}: {
	containerRef: RefObject<HTMLDivElement | null>;
}) {
	const router = useRouter();
	const [handoff, setHandoff] = useState<HandoffContext | null>(null);
	const [index, setIndex] = useState<BridgeIndexPayload | null>(null);
	const [progress, setProgress] = useState<ArchitectProgressSnapshot | null>(null);
	const [elapsedSec, setElapsedSec] = useState(0);
	const [actionBusy, setActionBusy] = useState(false);
	const prefilledRef = useRef(false);
	const clickedCreateRef = useRef(false);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const qs = new URLSearchParams(window.location.search);
		const docId = qs.get("docId")?.trim() || "";
		const pathId = qs.get("pathId")?.trim() || "";
		const nodeId = qs.get("nodeId")?.trim() || "";
		if (pathId) {
			recordLearningPathVisit({
				pathId,
				...(nodeId ? { nodeId } : {}),
				...(docId ? { docId } : {}),
			});
		}
		if (docId) {
			const architectError = qs.get("architectError")?.trim() || undefined;
			setHandoff({
				docId,
				docTitle: qs.get("docTitle")?.trim() || docId,
				sourceId: qs.get("sourceId")?.trim() || "",
				sourceName: qs.get("sourceName")?.trim() || "",
				started: qs.get("started") === "1",
				conversationId: qs.get("conversationId")?.trim() || "",
				...(architectError ? { architectError } : {}),
			});
		}
		void fetch("/api/library/learning-path/links", { cache: "no-store" })
			.then((r) => (r.ok ? r.json() : null))
			.then((data: BridgeIndexPayload | null) => {
				if (data) {
					setIndex(data);
					if (pathId) {
						const mappedDocId = docId || data.pathDocs[pathId] || undefined;
						recordLearningPathVisit({
							pathId,
							...(nodeId ? { nodeId } : {}),
							...(mappedDocId ? { docId: mappedDocId } : {}),
						});
					}
				}
			})
			.catch(() => {});
	}, []);

	const applyArchitectHandoff = useCallback((ctx: HandoffContext) => {
		if (ctx.started) {
			return true;
		}
		const root = containerRef.current;
		if (!root) return false;
		const pane = root.querySelector<HTMLElement>(".lp-architect-pane");
		if (pane?.hidden && !clickedCreateRef.current) {
			const createBtn = Array.from(root.querySelectorAll("button")).find((b) =>
				/create a path|创建学习路径|new path|新建路径|architect|规划/i.test(b.textContent ?? ""),
			);
			if (createBtn) {
				clickedCreateRef.current = true;
				createBtn.click();
			}
		}
		const textarea = root.querySelector<HTMLTextAreaElement>(".lp-architect-pane textarea, textarea");
		if (!textarea) return false;
		if (!textarea.value.trim()) {
			const sourceDesc = ctx.sourceName || ctx.docTitle;
			const prompt = [
				`请立即读取已导入的教材大纲包「${sourceDesc}」${ctx.sourceId ? `（sourceId: ${ctx.sourceId}）` : ""}，直接为《${ctx.docTitle}》生成并保存一条完整、可立即开始学习的 Learning Path。`,
				`请务必在每个知识节点的 sourceAnchor.reference 中保留「${ctx.docTitle} (${ctx.docId})」，并准确填写对应章节（chapter）与页码（pages）。`,
			].join("\n");
			setNativeTextareaValue(textarea, prompt);
		}
		return true;
	}, [containerRef]);

	// Auto-open Architect pane & prefill prompt once plugin mounts after handoff.
	useEffect(() => {
		clickedCreateRef.current = false;
		if (!handoff || prefilledRef.current) return;
		const root = containerRef.current;
		if (!root) return;
		if (applyArchitectHandoff(handoff)) {
			prefilledRef.current = true;
			return;
		}
		let rafId: number | null = null;
		const observer = new MutationObserver(() => {
			if (prefilledRef.current || rafId !== null) return;
			rafId = requestAnimationFrame(() => {
				rafId = null;
				if (!prefilledRef.current && applyArchitectHandoff(handoff)) {
					prefilledRef.current = true;
					observer.disconnect();
				}
			});
		});
		observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
		const timer = setTimeout(() => observer.disconnect(), 6000);
		return () => {
			clearTimeout(timer);
			if (rafId !== null) cancelAnimationFrame(rafId);
			observer.disconnect();
		};
	}, [handoff, containerRef, applyArchitectHandoff]);

	// Record Learning Path node/path visits when user interacts inside the plugin view.
	useEffect(() => {
		const root = containerRef.current;
		if (!root) return;

		const recordFromInteraction = (target: EventTarget | null) => {
			const { pathId, nodeId } = readVisitFromElementOrUrl(target);
			if (!pathId) return;
			const docId = index?.pathDocs[pathId] ?? undefined;
			recordLearningPathVisit({
				pathId,
				...(nodeId ? { nodeId } : {}),
				...(docId ? { docId } : {}),
			});
		};

		const onClick = (e: MouseEvent) => {
			// Capture attributes immediately and also re-check after plugin updates URL/DOM.
			recordFromInteraction(e.target);
			setTimeout(() => recordFromInteraction(null), 0);
		};
		const onPopState = () => recordFromInteraction(null);

		root.addEventListener("click", onClick, true);
		window.addEventListener("popstate", onPopState);
		return () => {
			root.removeEventListener("click", onClick, true);
			window.removeEventListener("popstate", onPopState);
		};
	}, [containerRef, index]);

	// Enhance `.lp-source-anchor` elements inside Node Inspector with a "跳回原教材" button.
	useEffect(() => {
		if (!index || index.documents.length === 0) return;
		const root = containerRef.current;
		if (!root) return;

		const enhanceAnchors = () => {
			const activePathTitle = root.querySelector(".lp-hub-header h2, .lp-path-title, [data-path-title]")?.textContent?.trim() ?? "";
			const pathDocId = activePathTitle ? (index.pathDocs[activePathTitle] ?? null) : null;

			for (const anchorEl of root.querySelectorAll<HTMLElement>(".lp-source-anchor")) {
				const rawText = anchorEl.textContent?.trim() ?? "";
				const parsed = parseFormattedSourceAnchor(rawText);
				const matched = matchLibraryDocumentForAnchor(
					{ reference: parsed.reference, pathTitle: activePathTitle, pathDocId },
					index.documents,
				);

				const nextSibling = anchorEl.nextElementSibling as HTMLElement | null;
				const existingBtn = nextSibling?.dataset?.lhLibraryJump === "1" ? nextSibling : null;

				if (!matched) {
					if (existingBtn) existingBtn.remove();
					continue;
				}

				const qs = new URLSearchParams({ docId: matched.id });
				if (parsed.pageNo !== null) qs.set("page", String(parsed.pageNo));
				if (parsed.chapter) qs.set("chapter", parsed.chapter);
				const href = `/library?${qs.toString()}`;
				const label = parsed.pageNo !== null
					? `跳回原教材 P.${parsed.pageNo}`
					: `打开原教材《${matched.title}》`;

				if (existingBtn) {
					if (existingBtn.textContent !== label) existingBtn.textContent = label;
					if (existingBtn.dataset.href !== href) existingBtn.dataset.href = href;
					continue;
				}

				const btn = document.createElement("button");
				btn.type = "button";
				btn.dataset.lhLibraryJump = "1";
				btn.dataset.href = href;
				btn.setAttribute("data-lhzh-skip", "");
				btn.className = "mt-1.5 inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent";
				btn.textContent = label;
				btn.addEventListener("click", () => {
					const { pathId, nodeId } = readVisitFromElementOrUrl(btn);
					if (pathId) {
						recordLearningPathVisit({
							pathId,
							...(nodeId ? { nodeId } : {}),
							docId: matched.id,
						});
					}
					const target = btn.dataset.href;
					if (target) router.push(target);
				});
				anchorEl.insertAdjacentElement("afterend", btn);
			}
		};

		let rafId: number | null = null;
		let applying = false;
		const runEnhance = () => {
			if (applying) return;
			applying = true;
			try {
				enhanceAnchors();
			} finally {
				applying = false;
			}
		};

		runEnhance();
		const observer = new MutationObserver(() => {
			if (applying || rafId !== null) return;
			rafId = requestAnimationFrame(() => {
				rafId = null;
				runEnhance();
			});
		});
		observer.observe(root, { childList: true, subtree: true });
		return () => {
			if (rafId !== null) cancelAnimationFrame(rafId);
			observer.disconnect();
		};
	}, [index, containerRef, router]);

	// Poll live Architect generation progress when handoff started in background.
	useEffect(() => {
		if (!handoff?.started || !handoff.conversationId) {
			setProgress(null);
			setElapsedSec(0);
			return;
		}
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const startedAt = Date.now();
		const tickTimer = setInterval(() => {
			if (!cancelled) setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
		}, 1000);

		const poll = async () => {
			try {
				const res = await fetch(
					`/api/library/learning-path/progress?conversationId=${encodeURIComponent(handoff.conversationId)}`,
					{ cache: "no-store" },
				);
				if (!res.ok || cancelled) return;
				const data = (await res.json()) as ArchitectProgressSnapshot;
				if (cancelled) return;
				setProgress(data);
				if (data.status === "running" && !data.savedPath) {
					timer = setTimeout(() => void poll(), 1200);
				}
			} catch {
				if (!cancelled) timer = setTimeout(() => void poll(), 2000);
			}
		};

		void poll();
		return () => {
			cancelled = true;
			clearInterval(tickTimer);
			if (timer) clearTimeout(timer);
		};
	}, [handoff?.started, handoff?.conversationId]);

	const handleProgressAction = useCallback(async (action: "abort" | "confirm_save") => {
		if (!handoff?.conversationId || actionBusy) return;
		setActionBusy(true);
		try {
			await fetch("/api/library/learning-path/progress", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ conversationId: handoff.conversationId, action }),
			});
			if (action === "confirm_save") {
				setProgress((prev) => (prev ? { ...prev, status: "running" } : prev));
			}
		} finally {
			setActionBusy(false);
		}
	}, [handoff?.conversationId, actionBusy]);

	const handleRetryAutoPlan = useCallback(async () => {
		if (!handoff || actionBusy) return;
		setActionBusy(true);
		try {
			const res = await fetch(`/api/library/documents/${encodeURIComponent(handoff.docId)}/learning-path`, {
				method: "POST",
			});
			const data = (await res.json().catch(() => null)) as { pluginUrl?: string } | null;
			if (res.ok && data?.pluginUrl) {
				window.location.assign(data.pluginUrl);
			}
		} finally {
			setActionBusy(false);
		}
	}, [handoff, actionBusy]);

	if (!handoff) return null;

	const isRunning = handoff.started && (!progress || (progress.status === "running" && !progress.savedPath));
	const isSaved = Boolean(progress?.savedPath);
	const errorText = progress?.error || (!handoff.started ? handoff.architectError : undefined);
	const previewText = (progress?.partialText || progress?.lastAssistantText || "").trim();

	return (
		<div className="flex flex-col gap-1.5 border-b border-border bg-accent/40 px-4 py-2.5 text-xs">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					{isSaved ? (
						<CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-500" />
					) : isRunning ? (
						<Loader2Icon className="size-3.5 shrink-0 animate-spin text-foreground" />
					) : (
						<BookOpenIcon className="size-3.5 shrink-0 text-foreground" />
					)}
					<span className="truncate font-medium text-foreground">
						{isSaved && progress?.savedPath
							? `学习路径已生成：《${progress.savedPath.title}》（${progress.savedPath.nodeCount} 个节点）`
							: errorText
								? `《${handoff.docTitle}》自动生成失败：${errorText}`
								: isRunning
									? `正在为《${handoff.docTitle}》生成学习路径…（已用时 ${elapsedSec}s）`
									: handoff.started
										? `《${handoff.docTitle}》规划对话已暂停，尚未保存路径`
										: `已预选教材：《${handoff.docTitle}》大纲包已交给 Learning Paths（请点击发送开始生成）`}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{isSaved && progress?.savedPath && (
						<Button
							type="button"
							size="sm"
							onClick={() => window.location.assign(`/plugins/learning-path/paths?pathId=${encodeURIComponent(progress.savedPath!.id)}`)}
							className="h-7 text-xs"
						>
							<RefreshCwIcon className="mr-1 size-3" /> 刷新查看路径
						</Button>
					)}
					{isRunning && handoff.conversationId && (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={actionBusy}
							onClick={() => void handleProgressAction("abort")}
							className="h-7 text-xs"
						>
							<SquareIcon className="mr-1 size-3" /> 中止生成
						</Button>
					)}
					{handoff.started && !isRunning && !isSaved && !errorText && handoff.conversationId && (
						<Button
							type="button"
							size="sm"
							disabled={actionBusy}
							onClick={() => void handleProgressAction("confirm_save")}
							className="h-7 text-xs"
						>
							<SparklesIcon className="mr-1 size-3" /> 确认立即生成并保存
						</Button>
					)}
					{errorText && (
						<Button
							type="button"
							size="sm"
							disabled={actionBusy}
							onClick={() => void handleRetryAutoPlan()}
							className="h-7 text-xs"
						>
							<RefreshCwIcon className="mr-1 size-3" /> 重试一键生成
						</Button>
					)}
					{!handoff.started && !errorText && (
						<Button
							type="button"
							size="sm"
							variant="secondary"
							onClick={() => void applyArchitectHandoff(handoff)}
							className="h-7 text-xs"
						>
							<SparklesIcon className="mr-1 size-3" /> 填入规划提示词
						</Button>
					)}
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => router.push(`/library?docId=${encodeURIComponent(handoff.docId)}`)}
						className="h-7 text-xs"
					>
						<ArrowLeftIcon className="mr-1 size-3" /> 返回教材
					</Button>
					<button
						type="button"
						onClick={() => setHandoff(null)}
						aria-label="关闭提示条"
						className="rounded p-1 text-muted-foreground hover:text-foreground"
					>
						<XIcon className="size-3.5" />
					</button>
				</div>
			</div>
			{previewText && !isSaved && (
				<p className="line-clamp-2 rounded bg-background/60 px-2.5 py-1 text-[11px] text-muted-foreground">
					{previewText}
				</p>
			)}
		</div>
	);
}
