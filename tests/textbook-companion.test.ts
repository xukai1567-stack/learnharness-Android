import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	MAX_COMPANION_IMAGE_BYTES,
	MAX_COMPANION_SELECTION_CHARS,
	buildCompanionContextMessage,
	companionStorageKey,
	isAllowedTextbookImageUrl,
	prepareCompanionImageAttachment,
	type TextbookCompanionContext,
} from "../components/library/textbook-ai-companion.tsx";

describe("companionStorageKey", () => {
	it("formats per-document localStorage key consistently", () => {
		assert.equal(companionStorageKey("doc-123"), "lh:library:companion-chat:doc-123");
		assert.equal(companionStorageKey("linear_algebra_v2"), "lh:library:companion-chat:linear_algebra_v2");
	});
});

describe("buildCompanionContextMessage", () => {
	const baseCtx: TextbookCompanionContext = {
		docId: "doc-calc",
		docTitle: "高等数学（上册）",
		chapterTitle: "第 3 章 微分中值定理",
		pageNo: 142,
	};

	it("includes docTitle, chapter, page number, and selected text when includeContextHeader is true", () => {
		const msg = buildCompanionContextMessage(
			"请解释拉格朗日中值定理的几何意义",
			{
				...baseCtx,
				selectedText: "如果函数 f(x) 在闭区间 [a,b] 上连续，\n  在开区间 (a,b) 内可导...",
			},
			true,
		);

		assert.ok(msg.includes("【教材伴读】《高等数学（上册）》 · 第 3 章 微分中值定理 · 第 142 页"));
		assert.ok(msg.includes("> 摘录：如果函数 f(x) 在闭区间 [a,b] 上连续， 在开区间 (a,b) 内可导..."));
		assert.ok(msg.endsWith("\n\n请解释拉格朗日中值定理的几何意义"));
	});

	it("includes clean image caption without leaking URL or local filesystem paths", () => {
		const withAlt = buildCompanionContextMessage(
			"这张图说明了什么？",
			{
				...baseCtx,
				imageUrl: "/api/library/documents/doc-calc/assets/fig3-2.png?token=secret",
				imageAlt: "图 3-2 切线与割线平行示意",
			},
			true,
		);
		assert.ok(withAlt.includes("参考插图：图 3-2 切线与割线平行示意"));
		assert.equal(withAlt.includes("/api/library/documents/"), false);
		assert.equal(withAlt.includes("token=secret"), false);
		assert.ok(withAlt.endsWith("\n\n这张图说明了什么？"));

		const withoutAlt = buildCompanionContextMessage(
			"讲解一下插图",
			{
				...baseCtx,
				imageUrl: "/Users/student/private/fig3-3.png",
			},
			true,
		);
		assert.ok(withoutAlt.includes("参考插图：已附带教材插图"));
		assert.equal(withoutAlt.includes("/Users/student"), false);
		assert.equal(withoutAlt.includes("fig3-3.png"), false);
	});

	it("omits context header on follow-up turns when includeContextHeader is false", () => {
		const msg = buildCompanionContextMessage(
			"  能再举一个反例吗？  ",
			{
				...baseCtx,
				selectedText: "这段选中的文字不应在追问中重复出现",
				imageUrl: "/api/library/documents/doc-calc/assets/fig3-2.png",
			},
			false,
		);
		assert.equal(msg, "能再举一个反例吗？");
	});

	it("truncates very long selectedText safely with an ellipsis", () => {
		const longText = "特征值与特征向量 ".repeat(200);
		assert.ok(longText.length > MAX_COMPANION_SELECTION_CHARS);

		const msg = buildCompanionContextMessage(
			"帮我提炼重点",
			{
				...baseCtx,
				selectedText: longText,
			},
			true,
		);

		const excerptLine = msg.split("\n").find((line) => line.startsWith("> 摘录："));
		assert.ok(excerptLine, "expected an excerpt line");
		const excerptBody = excerptLine.slice("> 摘录：".length);
		assert.ok(excerptBody.endsWith("…"), "expected truncated excerpt to end with ellipsis");
		assert.ok(
			excerptBody.length <= MAX_COMPANION_SELECTION_CHARS + 1,
			`expected excerpt length <= ${MAX_COMPANION_SELECTION_CHARS + 1}, got ${excerptBody.length}`,
		);
	});

	it("omits invalid page numbers and optional fields cleanly", () => {
		const msg = buildCompanionContextMessage(
			"这本书主要讲什么？",
			{
				docId: "doc-min",
				docTitle: "线性代数",
				pageNo: 0,
			},
			true,
		);
		assert.equal(msg, "【教材伴读】《线性代数》\n\n这本书主要讲什么？");
	});
});

describe("isAllowedTextbookImageUrl", () => {
	it("accepts assets and pages URLs belonging to the current docId", () => {
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/assets/fig3-2.png", "doc-calc"),
			true,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/assets/ch1/sub/fig.webp", "doc-calc"),
			true,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/pages/12/image", "doc-calc"),
			true,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc%20with%20space/assets/fig.jpg", "doc with space"),
			true,
		);
	});

	it("rejects cross-doc, external, protocol-relative, traversal, and non-asset URLs", () => {
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/other-doc/assets/fig.png", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("https://evil.example/api/library/documents/doc-calc/assets/fig.png", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("//evil.example/api/library/documents/doc-calc/assets/fig.png", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/assets/../../other-doc/assets/fig.png", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/assets/%2e%2e/secret.png", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/export?format=original", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("/api/library/documents/doc-calc/assets/", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("file:///etc/passwd", "doc-calc"),
			false,
		);
		assert.equal(
			isAllowedTextbookImageUrl("data:image/png;base64,AAAA", "doc-calc"),
			false,
		);
	});
});

describe("prepareCompanionImageAttachment", () => {
	it("fetches and encodes two same-named different-content images under different paths/docs into distinct base64 ImageContent blocks", async () => {
		const bytesA = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
		const bytesB = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
		const urlA = "/api/library/documents/doc-a/assets/ch1/diagram.png";
		const urlB = "/api/library/documents/doc-b/assets/ch2/diagram.png";

		const mockFetch: typeof globalThis.fetch = async (input) => {
			const url = String(input);
			if (url === urlA) {
				return new Response(bytesA, {
					status: 200,
					headers: { "Content-Type": "image/png; charset=binary" },
				});
			}
			if (url === urlB) {
				return new Response(bytesB, {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			}
			return new Response("not found", { status: 404 });
		};

		const attA = await prepareCompanionImageAttachment(urlA, "doc-a", mockFetch);
		const attB = await prepareCompanionImageAttachment(urlB, "doc-b", mockFetch);

		assert.equal(attA.type, "image");
		assert.equal(attA.mimeType, "image/png");
		assert.equal(attA.data, Buffer.from(bytesA).toString("base64"));

		assert.equal(attB.type, "image");
		assert.equal(attB.mimeType, "image/png");
		assert.equal(attB.data, Buffer.from(bytesB).toString("base64"));

		assert.notEqual(attA.data, attB.data);

		const promptText = buildCompanionContextMessage(
			"解释这张图",
			{
				docId: "doc-a",
				docTitle: "高等数学",
				imageUrl: urlA,
				imageAlt: "图 1-1",
			},
			true,
		);
		assert.equal(promptText.includes(urlA), false);
		assert.equal(promptText.includes("/api/library/documents/"), false);
	});

	it("rejects cross-doc URLs without calling fetch", async () => {
		let fetchCalled = false;
		const mockFetch: typeof globalThis.fetch = async () => {
			fetchCalled = true;
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { "Content-Type": "image/png" },
			});
		};

		await assert.rejects(
			() => prepareCompanionImageAttachment("/api/library/documents/doc-other/assets/fig.png", "doc-current", mockFetch),
			/当前教材/,
		);
		assert.equal(fetchCalled, false);
	});

	it("rejects non-image or unsupported MIME types", async () => {
		const htmlFetch: typeof globalThis.fetch = async () =>
			new Response("<html>not an image</html>", {
				status: 200,
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});

		await assert.rejects(
			() => prepareCompanionImageAttachment("/api/library/documents/doc-a/assets/fig.png", "doc-a", htmlFetch),
			/不支持的图片格式/,
		);

		const svgFetch: typeof globalThis.fetch = async () =>
			new Response("<svg></svg>", {
				status: 200,
				headers: { "Content-Type": "image/svg+xml" },
			});

		await assert.rejects(
			() => prepareCompanionImageAttachment("/api/library/documents/doc-a/assets/fig.svg", "doc-a", svgFetch),
			/不支持的图片格式/,
		);
	});

	it("rejects images exceeding the size limit", async () => {
		const bigChunk = new Uint8Array(2048);
		const oversizedFetch: typeof globalThis.fetch = async () =>
			new Response(bigChunk, {
				status: 200,
				headers: {
					"Content-Type": "image/jpeg",
					"Content-Length": String(MAX_COMPANION_IMAGE_BYTES + 1),
				},
			});

		await assert.rejects(
			() => prepareCompanionImageAttachment("/api/library/documents/doc-a/assets/big.jpg", "doc-a", oversizedFetch),
			/体积超过限制/,
		);

		const streamOversizeFetch: typeof globalThis.fetch = async () =>
			new Response(new Uint8Array(512), {
				status: 200,
				headers: { "Content-Type": "image/webp" },
			});

		await assert.rejects(
			() =>
				prepareCompanionImageAttachment("/api/library/documents/doc-a/assets/big.webp", "doc-a", {
					fetchImpl: streamOversizeFetch,
					maxBytes: 256,
				}),
			/体积超过限制/,
		);
	});

	it("respects AbortSignal when aborted before or during fetch", async () => {
		const controller = new AbortController();
		controller.abort();
		let fetchCalled = false;
		const mockFetch: typeof globalThis.fetch = async () => {
			fetchCalled = true;
			return new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { "Content-Type": "image/png" },
			});
		};

		await assert.rejects(
			() =>
				prepareCompanionImageAttachment("/api/library/documents/doc-a/assets/fig.png", "doc-a", {
					fetchImpl: mockFetch,
					signal: controller.signal,
				}),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(fetchCalled, false);
	});
});
