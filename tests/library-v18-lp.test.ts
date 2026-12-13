import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	matchLibraryDocumentForAnchor,
	normalizeLibrarySourceKey,
	parseCurriculumBundleMetadata,
	parseFormattedSourceAnchor,
} from "../src/core/library/index.ts";
import {
	buildArchitectCurriculumBundle,
	buildLearningPathBridgeIndex,
	exportDocumentBundle,
	findLinkedLearningPathNodes,
	importDocumentBundle,
	LibraryManager,
} from "../src/server/library/index.ts";

describe("Library v18: Learning Paths bidirectional integration & old-bundle recognition", () => {
	it("parses curriculum bundle headers, formatted source anchors & matches documents", () => {
		const meta = parseCurriculumBundleMetadata([
			"# Learning Path Source Bundle: 线性代数讲义",
			"",
			"## Canonical Source Metadata",
			"- **Document ID**: `doc_abc123`",
			"- **Logical URI**: `lh-doc://doc_abc123`",
			"- **Original Filename**: Linear_Algebra.pdf",
			"- **SHA-256**: `deadbeef1234567890abcdef`",
		].join("\n"));
		assert.equal(meta.title, "线性代数讲义");
		assert.equal(meta.docId, "doc_abc123");
		assert.equal(meta.originalFilename, "Linear_Algebra.pdf");
		assert.equal(meta.sha256, "deadbeef1234567890abcdef");

		assert.equal(normalizeLibrarySourceKey("线性代数讲义 (doc_abc123)-learning-path-source.md"), "线性代数讲义");

		const parsed = parseFormattedSourceAnchor("线性代数讲义 (doc_abc123) — chapter 第2章 矩阵, section 2.1, pages 42-45");
		assert.equal(parsed.reference, "线性代数讲义 (doc_abc123)");
		assert.equal(parsed.chapter, "第2章 矩阵");
		assert.equal(parsed.pages, "42-45");
		assert.equal(parsed.pageNo, 42);

		const docs = [
			{ id: "doc_new", title: "线性代数讲义", originalFilename: "linalg.pdf", originalDocId: "doc_old" },
		];
		assert.equal(matchLibraryDocumentForAnchor({ reference: "旧书 (doc_old)" }, docs)?.id, "doc_new");
		assert.equal(matchLibraryDocumentForAnchor({ reference: "线性代数讲义" }, docs)?.id, "doc_new");
	});

	it("reads Learning Paths v1 PathRecordFile, legacy learning-paths.json, and old uploaded source bundles", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v18-lp-"));
		const dataDir = path.join(dir, "data");
		const lpDir = path.join(dataDir, "plugins", "learning-path", "data");
		await fsp.mkdir(path.join(lpDir, "paths"), { recursive: true });
		await fsp.mkdir(path.join(lpDir, "sources"), { recursive: true });

		const mgr = new LibraryManager({ rootDir: path.join(dir, "lib") });
		try {
			const src = path.join(dir, "calculus.md");
			await fsp.writeFile(src, "# 第1章 极限\n\n极限定义。\n\n# 第2章 导数\n\n导数定义。\n", "utf8");
			const { document: doc } = await mgr.importFileFromPath({ sourcePath: src, title: "微积分教程" });
			const { job } = await mgr.enqueueParse({ docId: doc.id, options: { provider: "native" } });
			await mgr.waitForJob(job.id, 15_000);

			// Save an old-style curriculum bundle under sources/<uuid>.md
			const sourceId = "11111111-1111-4111-8111-111111111111";
			const bundleMd = buildArchitectCurriculumBundle(mgr, doc.id);
			await fsp.writeFile(path.join(lpDir, "sources", `${sourceId}.md`), bundleMd, "utf8");

			// Write a real Learning Paths v1 PathRecordFile wrapper `{ schemaVersion: 1, revision: 1, path: ... }`
			// where node.sourceAnchor.reference intentionally omits docId to test sourceSpine bundle recognition.
			await fsp.writeFile(
				path.join(lpDir, "paths", "path-calc.json"),
				JSON.stringify({
					schemaVersion: 1,
					revision: 1,
					path: {
						id: "path-calc",
						title: "微积分核心路线",
						sourceSpine: {
							mode: "uploaded",
							sources: [{ sourceId, name: "微积分教程-learning-path-source.md" }],
						},
						nodes: [
							{
								id: "n1",
								title: "极限概念",
								type: "concept",
								progression: "in_progress",
								sourceAnchor: { reference: "教材正文", chapter: "第1章 极限", pages: "12-15" },
							},
						],
					},
				}),
				"utf8",
			);

			// Also test legacy `learning-paths.json`
			await fsp.writeFile(
				path.join(lpDir, "learning-paths.json"),
				JSON.stringify({
					schemaVersion: 1,
					paths: [
						{
							id: "path-legacy",
							title: "旧版微积分路径",
							nodes: [
								{
									id: "n2",
									title: "导数应用",
									type: "concept",
									progression: "mastered",
									sourceAnchor: { reference: "微积分教程", chapter: "第2章 导数", pages: "38" },
								},
							],
						},
					],
				}),
				"utf8",
			);

			const chapters = mgr.store.listChapters(doc.id);
			const summary = findLinkedLearningPathNodes(doc, dataDir, chapters);
			assert.equal(summary.pluginInstalled, true);
			assert.equal(summary.totalPaths, 2);
			assert.equal(summary.linkedNodes.length, 2);
			assert.equal(summary.linkedNodes[0]!.pageNo, 12);
			assert.equal(summary.linkedNodes[1]!.pageNo, 38);
			assert.equal(summary.linkedNodes[1]!.progressionState, "mastered");

			const bridge = buildLearningPathBridgeIndex(mgr, dataDir);
			assert.equal(bridge.pluginInstalled, true);
			assert.equal(bridge.pathDocs["path-calc"], doc.id);
			assert.equal(bridge.pathDocs["微积分核心路线"], doc.id);
		} finally {
			mgr.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("preserves originalDocId across .lhdoc.zip import so old bundles still link to existing paths", async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-v18-zip-"));
		const dataDir = path.join(dir, "data");
		const lpDir = path.join(dataDir, "plugins", "learning-path", "data");
		await fsp.mkdir(path.join(lpDir, "paths"), { recursive: true });

		const mgrA = new LibraryManager({ rootDir: path.join(dir, "libA") });
		const mgrB = new LibraryManager({ rootDir: path.join(dir, "libB") });
		try {
			const src = path.join(dir, "physics.md");
			await fsp.writeFile(src, "# 第1章 力学\n\n牛顿定律。\n", "utf8");
			const { document: docA } = await mgrA.importFileFromPath({ sourcePath: src, title: "大学物理" });
			const { job } = await mgrA.enqueueParse({ docId: docA.id, options: { provider: "native" } });
			await mgrA.waitForJob(job.id, 15_000);

			// Existing Learning Path references docA.id
			await fsp.writeFile(
				path.join(lpDir, "paths", "path-phys.json"),
				JSON.stringify({
					schemaVersion: 1,
					revision: 1,
					path: {
						id: "path-phys",
						title: "物理路径",
						nodes: [
							{
								id: "np1",
								title: "牛顿第二定律",
								type: "concept",
								progression: "unstarted",
								sourceAnchor: { reference: `大学物理 (${docA.id})`, pages: "5" },
							},
						],
					},
				}),
				"utf8",
			);

			const bundleZip = path.join(dir, "physics.lhdoc.zip");
			await exportDocumentBundle(mgrA, docA.id, bundleZip);
			const imported = await importDocumentBundle(mgrB, bundleZip);
			assert.equal(imported.document.sourceMeta.originalDocId, docA.id);

			const links = findLinkedLearningPathNodes(imported.document, dataDir, mgrB.store.listChapters(imported.document.id));
			assert.equal(links.linkedNodes.length, 1);
			assert.equal(links.linkedNodes[0]!.pageNo, 5);
		} finally {
			mgrA.close();
			mgrB.close();
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("builds concise one-click Architect auto-plan prompt with sourceId and anchor rules", async () => {
		const { buildArchitectAutoPlanPrompt } = await import("../src/server/library/learning-paths");
		const prompt = buildArchitectAutoPlanPrompt(
			{ id: "doc_123", title: "高等数学" },
			"src_abc",
			"高等数学 (doc_123).md",
		);
		assert.ok(prompt.includes("src_abc"));
		assert.ok(prompt.includes("高等数学 (doc_123)"));
		assert.ok(prompt.includes("不要停下来反问确认"));
		assert.ok(prompt.length < 600);
	});
});
