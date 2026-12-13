"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftIcon, BookOpenIcon, SparklesIcon, XIcon } from "lucide-react";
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
	const prefilledRef = useRef(false);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const qs = new URLSearchParams(window.location.search);
		const docId = qs.get("docId")?.trim() || "";
		if (docId) {
			setHandoff({
				docId,
				docTitle: qs.get("docTitle")?.trim() || docId,
				sourceId: qs.get("sourceId")?.trim() || "",
				sourceName: qs.get("sourceName")?.trim() || "",
				started: qs.get("started") === "1",
				conversationId: qs.get("conversationId")?.trim() || "",
			});
		}
		void fetch("/api/library/learning-path/links", { cache: "no-store" })
			.then((r) => (r.ok ? r.json() : null))
			.then((data: BridgeIndexPayload | null) => {
				if (data) setIndex(data);
			})
			.catch(() => {});
	}, []);

	const applyArchitectHandoff = useCallback((ctx: HandoffContext) => {
		const root = containerRef.current;
		if (!root) return false;
		const pane = root.querySelector<HTMLElement>(".lp-architect-pane");
		if (pane?.hidden) {
			const createBtn = Array.from(root.querySelectorAll("button")).find((b) =>
				/create a path|创建学习路径|new path|新建路径|architect|规划/i.test(b.textContent ?? ""),
			);
			createBtn?.click();
		}
		if (ctx.started) {
			return Boolean(pane && !pane.hidden) || Boolean(root.querySelector(".lp-architect-pane"));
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
		if (!handoff || prefilledRef.current) return;
		const root = containerRef.current;
		if (!root) return;
		if (applyArchitectHandoff(handoff)) {
			prefilledRef.current = true;
			return;
		}
		const observer = new MutationObserver(() => {
			if (!prefilledRef.current && applyArchitectHandoff(handoff)) {
				prefilledRef.current = true;
				observer.disconnect();
			}
		});
		observer.observe(root, { childList: true, subtree: true, attributes: true });
		const timer = setTimeout(() => observer.disconnect(), 6000);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
		};
	}, [handoff, containerRef, applyArchitectHandoff]);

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
					existingBtn.textContent = label;
					existingBtn.dataset.href = href;
					continue;
				}

				const btn = document.createElement("button");
				btn.type = "button";
				btn.dataset.lhLibraryJump = "1";
				btn.dataset.href = href;
				btn.className = "mt-1.5 inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent";
				btn.textContent = label;
				btn.addEventListener("click", () => {
					const target = btn.dataset.href;
					if (target) router.push(target);
				});
				anchorEl.insertAdjacentElement("afterend", btn);
			}
		};

		enhanceAnchors();
		const observer = new MutationObserver(() => enhanceAnchors());
		observer.observe(root, { childList: true, subtree: true, characterData: true });
		return () => observer.disconnect();
	}, [index, containerRef, router]);

	if (!handoff) return null;

	return (
		<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-accent/40 px-4 py-2 text-xs">
			<div className="flex min-w-0 items-center gap-2">
				<BookOpenIcon className="size-3.5 shrink-0 text-foreground" />
				<span className="truncate font-medium text-foreground">
					{handoff.started
						? `已一键将《${handoff.docTitle}》大纲包交给 Learning Paths，Architect 正在自动生成学习路径…`
						: `已预选教材：《${handoff.docTitle}》大纲包已交给 Learning Paths（请点击发送开始生成）`}
				</span>
			</div>
			<div className="flex shrink-0 items-center gap-1.5">
				{!handoff.started && (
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
	);
}
