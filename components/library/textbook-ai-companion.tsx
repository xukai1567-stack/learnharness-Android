"use client";

import Link from "next/link";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
	ArrowUpIcon,
	BookOpenIcon,
	ChevronDownIcon,
	ChevronUpIcon,
	ExternalLinkIcon,
	Loader2Icon,
	MessageSquarePlusIcon,
	SparklesIcon,
	WrenchIcon,
	XIcon,
} from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import { MarkdownDisplayOnlyContext } from "@/components/md-blocks";
import { SessionModel } from "@/components/session-core";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { LhMessage, LhViewMessage } from "@/src/core";

export interface TextbookCompanionContext {
	docId: string;
	docTitle: string;
	chapterTitle?: string;
	pageNo?: number;
	selectedText?: string;
	imageUrl?: string;
	imageAlt?: string;
}

export interface TextbookCompanionPrompt {
	id: number;
	text: string;
	imageUrl?: string;
	imageAlt?: string;
}

export interface TextbookAiCompanionProps {
	open: boolean;
	onClose: () => void;
	context: TextbookCompanionContext;
	pendingPrompt?: TextbookCompanionPrompt | null;
}

export const MAX_COMPANION_SELECTION_CHARS = 800;

export function companionStorageKey(docId: string): string {
	return `lh:library:companion-chat:${docId}`;
}

export function buildCompanionContextMessage(
	userText: string,
	ctx: TextbookCompanionContext,
	includeContextHeader: boolean,
): string {
	const trimmed = userText.trim();
	if (!includeContextHeader) return trimmed;

	const headerParts: string[] = [`《${ctx.docTitle}》`];
	const chapter = ctx.chapterTitle?.trim();
	if (chapter) headerParts.push(chapter);
	if (typeof ctx.pageNo === "number" && Number.isFinite(ctx.pageNo) && ctx.pageNo > 0) {
		headerParts.push(`第 ${Math.floor(ctx.pageNo)} 页`);
	}

	const lines: string[] = [`【教材伴读】${headerParts.join(" · ")}`];

	const rawSelection = ctx.selectedText?.replace(/\s+/g, " ").trim();
	if (rawSelection) {
		const excerpt =
			rawSelection.length > MAX_COMPANION_SELECTION_CHARS
				? `${rawSelection.slice(0, MAX_COMPANION_SELECTION_CHARS).trimEnd()}…`
				: rawSelection;
		lines.push(`> 摘录：${excerpt}`);
	}

	const imageUrl = ctx.imageUrl?.trim();
	if (imageUrl) {
		const alt = ctx.imageAlt?.trim();
		lines.push(alt ? `参考插图：${alt} (${imageUrl})` : `参考插图：${imageUrl}`);
	}

	const header = lines.join("\n");
	return trimmed ? `${header}\n\n${trimmed}` : header;
}

function readStoredChatId(docId: string): string | null {
	if (typeof window === "undefined") return null;
	try {
		const value = window.localStorage.getItem(companionStorageKey(docId));
		return value && value.trim() ? value.trim() : null;
	} catch {
		return null;
	}
}

function writeStoredChatId(docId: string, chatId: string): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(companionStorageKey(docId), chatId);
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}

function clearStoredChatId(docId: string): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.removeItem(companionStorageKey(docId));
	} catch {
		// Ignore storage errors.
	}
}

function formatCompanionError(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "发送失败，请稍后重试。";
	try {
		const parsed = JSON.parse(trimmed) as { code?: unknown; error?: unknown } | null;
		if (parsed?.code === "models_not_configured") {
			return "尚未配置 AI 模型，请先前往设置完成模型配置。";
		}
		if (typeof parsed?.error === "string" && parsed.error.trim()) {
			return parsed.error.trim();
		}
	} catch {
		// Plain-text error message.
	}
	return trimmed;
}

const QUICK_PROMPTS = [
	"总结当前页的核心要点",
	"用通俗例子解释本节概念",
	"结合本节内容出 2 道自测题",
] as const;

interface ChatRecordPayload {
	messages?: LhMessage[];
	turnInFlight?: boolean;
	turnError?: string;
}

function CompanionMessageItem({
	message,
	activeMarkdownPartId,
	chatId,
}: {
	message: LhViewMessage;
	activeMarkdownPartId: string | undefined;
	chatId: string | null;
}) {
	if (message.role === "user") {
		const text = message.parts
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text)
			.join("\n")
			.trim();
		if (!text) return null;
		return (
			<div className="flex justify-end">
				<div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm leading-relaxed text-primary-foreground shadow-xs">
					{text}
				</div>
			</div>
		);
	}

	const textParts = message.parts.filter(
		(p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0,
	);
	const hasStreamingReasoning = message.parts.some(
		(p) => p.type === "reasoning" && p.id !== undefined && p.id === activeMarkdownPartId,
	);
	const toolParts = message.parts.filter((p) => p.type.startsWith("tool-"));

	if (textParts.length === 0 && !hasStreamingReasoning && toolParts.length === 0) {
		return null;
	}

	return (
		<div className="flex flex-col gap-2">
			{hasStreamingReasoning && textParts.length === 0 && (
				<div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
					<Loader2Icon className="size-3.5 animate-spin" />
					<span>正在思考…</span>
				</div>
			)}
			{textParts.map((part, idx) => {
				const isStreaming = part.id !== undefined && part.id === activeMarkdownPartId;
				return (
					<div
						key={part.id ?? idx}
						className="min-w-0 max-w-full rounded-2xl rounded-bl-sm border border-border/60 bg-muted/35 px-3.5 py-2.5 text-sm leading-relaxed text-foreground"
						data-lhzh-skip=""
					>
						<MarkdownDisplayOnlyContext.Provider value={true}>
							<MessageResponse streaming={isStreaming}>{part.text ?? ""}</MessageResponse>
						</MarkdownDisplayOnlyContext.Provider>
					</div>
				);
			})}
			{toolParts.length > 0 && (
				<div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 px-2.5 py-1.5 text-xs text-muted-foreground">
					<span className="inline-flex items-center gap-1.5 truncate">
						<WrenchIcon className="size-3 shrink-0" />
						<span>包含互动练习或工具卡片</span>
					</span>
					{chatId && (
						<Link
							href={`/chat/${encodeURIComponent(chatId)}`}
							className="shrink-0 font-medium text-primary hover:underline"
						>
							主聊天页查看
						</Link>
					)}
				</div>
			)}
		</div>
	);
}

export function TextbookAiCompanion({
	open,
	onClose,
	context,
	pendingPrompt,
}: TextbookAiCompanionProps) {
	const [chatId, setChatId] = useState<string | null>(() => readStoredChatId(context.docId));
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [creatingChat, setCreatingChat] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);
	const [input, setInput] = useState("");
	const [expanded, setExpanded] = useState(false);
	const [, bumpModelVersion] = useReducer((n: number) => n + 1, 0);

	const modelRef = useRef<SessionModel | null>(null);
	const loadedChatIdRef = useRef<string | null>(null);
	const lastDocIdRef = useRef<string>(context.docId);
	const lastHandledPromptIdRef = useRef<number | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLTextAreaElement | null>(null);

	// Reset bound session when switching textbooks.
	useEffect(() => {
		if (lastDocIdRef.current === context.docId) return;
		lastDocIdRef.current = context.docId;
		modelRef.current?.stop();
		modelRef.current = null;
		loadedChatIdRef.current = null;
		setLocalError(null);
		setChatId(readStoredChatId(context.docId));
		bumpModelVersion();
	}, [context.docId]);

	// Release active SSE stream when drawer closes (Connection Diet A).
	useEffect(() => {
		if (open) return;
		modelRef.current?.stop();
		loadedChatIdRef.current = null;
	}, [open]);

	// Cleanup stream on unmount.
	useEffect(() => {
		return () => {
			modelRef.current?.stop();
		};
	}, []);

	// Load existing chat history when opened with a bound chatId.
	useEffect(() => {
		if (!open || !chatId || loadedChatIdRef.current === chatId) return;
		const controller = new AbortController();
		let cancelled = false;
		setLoadingHistory(true);
		setLocalError(null);

		void (async () => {
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, {
					cache: "no-store",
					signal: controller.signal,
				});
				if (cancelled) return;
				if (res.status === 404) {
					clearStoredChatId(context.docId);
					modelRef.current?.stop();
					modelRef.current = null;
					loadedChatIdRef.current = null;
					setChatId(null);
					bumpModelVersion();
					return;
				}
				if (!res.ok) {
					setLocalError(`加载历史对话失败 (${res.status})`);
					return;
				}
				const data = (await res.json()) as ChatRecordPayload;
				if (cancelled) return;

				modelRef.current?.stop();
				const model = new SessionModel({
					chatId,
					initialMessages: Array.isArray(data.messages) ? data.messages : [],
					initialError: typeof data.turnError === "string" ? data.turnError : undefined,
					onChange: bumpModelVersion,
				});
				modelRef.current = model;
				loadedChatIdRef.current = chatId;
				bumpModelVersion();
				if (data.turnInFlight === true) {
					void model.resumeStream(false);
				}
			} catch (err) {
				if (cancelled || controller.signal.aborted) return;
				setLocalError(err instanceof Error ? err.message : "加载历史对话失败");
			} finally {
				if (!cancelled) setLoadingHistory(false);
			}
		})();

		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [open, chatId, context.docId]);

	const sessionState = modelRef.current?.getState() ?? null;
	const messages: LhViewMessage[] = sessionState?.messages ?? [];
	const status = sessionState?.status ?? "ready";
	const busy = creatingChat || status === "submitted" || status === "streaming";
	const errorText = localError ?? (sessionState?.error ? formatCompanionError(sessionState.error.message) : null);

	const sendMessage = useCallback(
		async (
			rawText: string,
			opts?: { ctxOverride?: TextbookCompanionContext; forceContextHeader?: boolean },
		) => {
			const trimmed = rawText.trim();
			if (!trimmed || creatingChat) return;

			const currentModel = modelRef.current;
			const currentStatus = currentModel?.getState().status ?? "ready";
			if (currentStatus === "submitted" || currentStatus === "streaming") return;

			setLocalError(null);

			let activeChatId = chatId;
			let activeModel = currentModel;
			const existingCount = activeModel ? activeModel.getState().messages.length : 0;
			const includeHeader = opts?.forceContextHeader ?? existingCount === 0;
			const payload = buildCompanionContextMessage(
				trimmed,
				opts?.ctxOverride ?? context,
				includeHeader,
			);

			if (!activeChatId) {
				setCreatingChat(true);
				try {
					const res = await fetch("/api/chats", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ title: `教材伴读 · ${context.docTitle}` }),
					});
					if (!res.ok) {
						const errBody = await res.text().catch(() => "");
						setLocalError(formatCompanionError(errBody || `创建对话失败 (${res.status})`));
						return;
					}
					const created = (await res.json()) as { id?: string };
					if (!created.id) {
						setLocalError("创建对话失败：未返回对话 ID。");
						return;
					}
					activeChatId = created.id;
					writeStoredChatId(context.docId, activeChatId);
					setChatId(activeChatId);
				} catch (err) {
					setLocalError(err instanceof Error ? err.message : "创建对话失败");
					return;
				} finally {
					setCreatingChat(false);
				}
			}

			if (!activeModel || activeModel.chatId !== activeChatId) {
				activeModel?.stop();
				activeModel = new SessionModel({
					chatId: activeChatId,
					initialMessages: [],
					onChange: bumpModelVersion,
				});
				modelRef.current = activeModel;
				loadedChatIdRef.current = activeChatId;
				bumpModelVersion();
			}

			void activeModel.send({ type: "text", text: payload });
		},
		[chatId, context, creatingChat],
	);

	// Auto-send pendingPrompt whenever its id changes (after any pending history load finishes).
	useEffect(() => {
		if (!open || !pendingPrompt || loadingHistory || creatingChat) return;
		if (chatId && loadedChatIdRef.current !== chatId) return;
		if (lastHandledPromptIdRef.current === pendingPrompt.id) return;
		lastHandledPromptIdRef.current = pendingPrompt.id;

		if (status === "submitted" || status === "streaming") {
			setInput(pendingPrompt.text);
			return;
		}

		const mergedCtx: TextbookCompanionContext = {
			...context,
			...(pendingPrompt.imageUrl ? { imageUrl: pendingPrompt.imageUrl } : {}),
			...(pendingPrompt.imageAlt ? { imageAlt: pendingPrompt.imageAlt } : {}),
		};
		void sendMessage(pendingPrompt.text, {
			ctxOverride: mergedCtx,
			forceContextHeader: true,
		});
	}, [open, pendingPrompt, loadingHistory, creatingChat, chatId, status, context, sendMessage]);

	// Auto-scroll to bottom on new messages / streaming updates.
	useEffect(() => {
		if (!open) return;
		const el = scrollRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
	}, [open, messages.length, status, sessionState?.activeMarkdownPartId]);

	const handleNewChat = useCallback(() => {
		modelRef.current?.stop();
		modelRef.current = null;
		loadedChatIdRef.current = null;
		clearStoredChatId(context.docId);
		setChatId(null);
		setLocalError(null);
		setInput("");
		bumpModelVersion();
		inputRef.current?.focus();
	}, [context.docId]);

	const handleSubmit = useCallback(
		(e?: React.FormEvent) => {
			e?.preventDefault();
			const trimmed = input.trim();
			if (!trimmed || busy) return;
			setInput("");
			void sendMessage(trimmed);
		},
		[input, busy, sendMessage],
	);

	if (!open) return null;

	const contextBadgeParts: string[] = [];
	if (typeof context.pageNo === "number" && context.pageNo > 0) {
		contextBadgeParts.push(`第 ${Math.floor(context.pageNo)} 页`);
	}
	if (context.chapterTitle?.trim()) {
		contextBadgeParts.push(context.chapterTitle.trim());
	}
	const contextBadge = contextBadgeParts.join(" · ") || context.docTitle;

	return (
		<>
			{/* Mobile backdrop overlay */}
			<div
				className="fixed inset-0 z-30 bg-black/40 backdrop-blur-[1px] lg:hidden"
				onClick={onClose}
				aria-hidden="true"
			/>

			<aside
				aria-label="教材 AI 伴读"
				className={cn(
					"fixed inset-x-0 bottom-0 z-40 flex flex-col rounded-t-2xl border-t border-border/70 bg-background shadow-2xl transition-[height] duration-200",
					expanded ? "h-[88dvh]" : "h-[62dvh]",
					"lg:static lg:z-auto lg:h-full lg:w-[380px] xl:w-[420px] lg:shrink-0 lg:rounded-none lg:border-t-0 lg:border-l lg:border-border/60 lg:shadow-none",
				)}
			>
				{/* Mobile drag handle */}
				<div className="flex justify-center pt-2 pb-1 lg:hidden">
					<button
						type="button"
						onClick={() => setExpanded((v) => !v)}
						aria-label={expanded ? "收起伴读抽屉" : "展开伴读抽屉"}
						className="h-1.5 w-10 rounded-full bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/50"
					/>
				</div>

				{/* Header */}
				<header className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2.5">
					<div className="flex min-w-0 flex-1 flex-col gap-0.5">
						<div className="flex items-center gap-1.5">
							<SparklesIcon className="size-4 shrink-0 text-primary" />
							<span className="text-sm font-semibold text-foreground">AI 伴读</span>
						</div>
						<span
							className="inline-flex max-w-full items-center gap-1 truncate text-xs text-muted-foreground"
							title={contextBadge}
						>
							<BookOpenIcon className="size-3 shrink-0" />
							<span className="truncate">{contextBadge}</span>
						</span>
					</div>

					<div className="flex shrink-0 items-center gap-1">
						{chatId && (
							<Link
								href={`/chat/${encodeURIComponent(chatId)}`}
								className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-border/70 bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
								title="在主聊天页展开当前伴读会话"
							>
								<ExternalLinkIcon className="size-3 shrink-0" />
								<span>主聊天页展开</span>
							</Link>
						)}

						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={handleNewChat}
							disabled={busy}
							className="h-7 whitespace-nowrap px-2 text-xs text-muted-foreground hover:text-foreground"
							title="开始新对话"
						>
							<MessageSquarePlusIcon className="size-3.5 sm:mr-1" />
							<span className="hidden sm:inline">新对话</span>
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							onClick={() => setExpanded((v) => !v)}
							aria-label={expanded ? "恢复默认高度" : "展开全屏高度"}
							className="size-7 text-muted-foreground hover:text-foreground lg:hidden"
						>
							{expanded ? <ChevronDownIcon className="size-4" /> : <ChevronUpIcon className="size-4" />}
						</Button>

						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							onClick={onClose}
							aria-label="关闭 AI 伴读"
							className="size-7 text-muted-foreground hover:text-foreground"
						>
							<XIcon className="size-4" />
						</Button>
					</div>
				</header>

				{/* Message list */}
				<div
					ref={scrollRef}
					className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
				>
					{loadingHistory ? (
						<div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
							<Loader2Icon className="size-4 animate-spin" />
							<span>正在加载历史伴读记录…</span>
						</div>
					) : messages.length === 0 ? (
						<div className="flex h-full flex-col items-center justify-center gap-3 px-2 text-center">
							<div className="flex size-10 items-center justify-center rounded-full bg-primary/10 text-primary">
								<SparklesIcon className="size-5" />
							</div>
							<div className="space-y-1">
								<p className="text-sm font-medium text-foreground">
									随时就《{context.docTitle}》向 AI 提问
								</p>
								<p className="text-xs text-muted-foreground">
									自动附带当前章节与页码上下文，对话将持久保存。
								</p>
							</div>
							<div className="flex flex-wrap justify-center gap-1.5 pt-1">
								{QUICK_PROMPTS.map((q) => (
									<button
										key={q}
										type="button"
										disabled={busy}
										onClick={() => void sendMessage(q, { forceContextHeader: true })}
										className="rounded-full border border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
									>
										{q}
									</button>
								))}
							</div>
						</div>
					) : (
						<>
							{messages.map((m) => (
								<CompanionMessageItem
									key={m.id}
									message={m}
									activeMarkdownPartId={sessionState?.activeMarkdownPartId}
									chatId={chatId}
								/>
							))}
							{(creatingChat || status === "submitted") && (
								<div className="inline-flex items-center gap-1.5 rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
									<Loader2Icon className="size-3.5 animate-spin" />
									<span>{creatingChat ? "正在创建伴读会话…" : "AI 正在思考…"}</span>
								</div>
							)}
						</>
					)}
				</div>

				{/* Error banner */}
				{errorText && (
					<div className="mx-3 mb-2 flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
						<span className="break-words">{errorText}</span>
						<button
							type="button"
							onClick={() => {
								setLocalError(null);
								modelRef.current?.clearError();
							}}
							aria-label="关闭错误提示"
							className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
						>
							<XIcon className="size-3.5" />
						</button>
					</div>
				)}

				{/* Composer */}
				<form
					onSubmit={handleSubmit}
					className="border-t border-border/60 bg-background px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
				>
					<div className="flex items-end gap-2 rounded-xl border border-border/70 bg-muted/30 px-2.5 py-1.5 focus-within:border-primary/60 focus-within:bg-background">
						<textarea
							ref={inputRef}
							rows={1}
							value={input}
							onChange={(e) => setInput(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
									e.preventDefault();
									handleSubmit();
								}
							}}
							placeholder="输入问题，按 Enter 发送…"
							disabled={busy}
							className="max-h-28 min-h-[36px] flex-1 resize-none bg-transparent py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-60"
						/>
						<Button
							type="submit"
							size="icon-sm"
							disabled={busy || !input.trim()}
							aria-label="发送问题"
							className="mb-0.5 size-8 shrink-0 rounded-lg"
						>
							{busy ? <Loader2Icon className="size-4 animate-spin" /> : <ArrowUpIcon className="size-4" />}
						</Button>
					</div>
				</form>
			</aside>
		</>
	);
}
