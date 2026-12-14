import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	MAX_COMPANION_SELECTION_CHARS,
	buildCompanionContextMessage,
	companionStorageKey,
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

	it("includes image reference with alt text and without alt text", () => {
		const withAlt = buildCompanionContextMessage(
			"这张图说明了什么？",
			{
				...baseCtx,
				imageUrl: "/api/library/documents/doc-calc/assets/fig3-2.png",
				imageAlt: "图 3-2 切线与割线平行示意",
			},
			true,
		);
		assert.ok(
			withAlt.includes("参考插图：图 3-2 切线与割线平行示意 (/api/library/documents/doc-calc/assets/fig3-2.png)"),
		);
		assert.ok(withAlt.endsWith("\n\n这张图说明了什么？"));

		const withoutAlt = buildCompanionContextMessage(
			"讲解一下插图",
			{
				...baseCtx,
				imageUrl: "/api/library/documents/doc-calc/assets/fig3-3.png",
			},
			true,
		);
		assert.ok(withoutAlt.includes("参考插图：/api/library/documents/doc-calc/assets/fig3-3.png"));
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
