import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	extractGeneralBilingualQueryGroups,
	rankGeneralEvidenceCandidates,
} from "../src/core/qdvl/retrieval.ts";
import {
	readCachedWebImage,
	retrieveVisualEvidence,
	searchWebReferenceImages,
	type VisualDocRecord,
	type VisualFigureRecord,
} from "../src/server/visual/evidence.ts";

const DOCS: VisualDocRecord[] = [
	{
		id: "doc-bio-1",
		title: "细胞生物学（第5版）",
		sha256: "sha256-bio-1",
		courseId: "course-bio",
		docKind: "textbook",
		parseVersion: "mineru-2.1",
	},
	{
		id: "doc-anat-2",
		title: "系统解剖学",
		sha256: "sha256-anat-2",
		courseId: "course-anat",
		docKind: "textbook",
		parseVersion: "mineru-2.1",
	},
];

const FIGURES_BY_DOC: Record<string, VisualFigureRecord[]> = {
	"doc-bio-1": [
		{
			id: "fig-mito",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig3_2_mito.png",
			pageNo: 45,
			chapter: "第三章 线粒体与叶绿体",
			heading: "线粒体超微结构",
			caption: "图 3-2 线粒体超微结构模式图，示外膜、内膜与线粒体嵴（cristae）",
			nearbyText: "线粒体内膜向基质折叠形成嵴（cristae），增大呼吸链酶复合物附着面积。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig3_2_mito.png",
		},
		{
			id: "fig-atp",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig3_5_atp.png",
			pageNo: 52,
			chapter: "第三章 线粒体与叶绿体",
			heading: "氧化磷酸化",
			caption: "图 3-5 ATP合酶（ATP synthase）质子通道与F0F1复合体",
			nearbyText: "质子梯度驱动ATP合酶旋转催化ADP磷酸化生成ATP。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig3_5_atp.png",
		},
		{
			id: "fig-golgi",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig4_1_golgi.png",
			pageNo: 78,
			chapter: "第四章 内膜系统",
			heading: "高尔基体",
			caption: "图 4-1 高尔基体（Golgi apparatus）顺面与反面囊泡运输",
			nearbyText: "高尔基体负责蛋白质糖基化修饰与分选。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig4_1_golgi.png",
		},
		{
			id: "fig-er",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig4_3_er.png",
			pageNo: 81,
			chapter: "第四章 内膜系统",
			heading: "内质网",
			caption: "图 4-3 粗面内质网（rough endoplasmic reticulum）与核糖体",
			nearbyText: "粗面内质网表面附着核糖体，参与分泌蛋白合成。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig4_3_er.png",
		},
		{
			id: "fig-membrane",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig2_1_membrane.png",
			pageNo: 22,
			chapter: "第二章 细胞膜",
			heading: "流动镶嵌模型",
			caption: "图 2-1 细胞膜磷脂双分子层（phospholipid bilayer）流动镶嵌模型",
			nearbyText: "膜蛋白镶嵌或贯穿磷脂双分子层。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig2_1_membrane.png",
		},
		{
			id: "fig-nucleus",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig5_1_nucleus.png",
			pageNo: 102,
			chapter: "第五章 细胞核",
			heading: "核孔复合体",
			caption: "图 5-1 核膜与核孔复合体（nuclear pore complex）结构",
			nearbyText: "核孔复合体调控大分子进出细胞核。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig5_1_nucleus.png",
		},
		{
			id: "fig-mitosis",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig8_2_mitosis.png",
			pageNo: 165,
			chapter: "第八章 细胞周期",
			heading: "有丝分裂",
			caption: "图 8-2 有丝分裂（mitosis）中期纺锤体与染色体排列",
			nearbyText: "纺锤丝牵引染色体排列在赤道板上。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig8_2_mitosis.png",
		},
		{
			id: "fig-chloro",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig3_8_chloro.png",
			pageNo: 60,
			chapter: "第三章 线粒体与叶绿体",
			heading: "叶绿体类囊体",
			caption: "图 3-8 叶绿体类囊体（thylakoid）与基粒结构",
			nearbyText: "光反应在类囊体膜上进行。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig3_8_chloro.png",
		},
		{
			id: "fig-lyso",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig4_6_lyso.png",
			pageNo: 90,
			chapter: "第四章 内膜系统",
			heading: "溶酶体",
			caption: "图 4-6 溶酶体（lysosome）酸性水解酶与自噬",
			nearbyText: "溶酶体含有多种酸性水解酶。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig4_6_lyso.png",
		},
		{
			id: "fig-cyto",
			docId: "doc-bio-1",
			docSha256: "sha256-bio-1",
			relPath: "images/fig6_1_cyto.png",
			pageNo: 120,
			chapter: "第六章 细胞骨架",
			heading: "微管与微丝",
			caption: "图 6-1 微管（microtubule）二聚体装配与极性",
			nearbyText: "微管由alpha和beta微管蛋白异二聚体组成。",
			imageUrl: "/api/library/documents/doc-bio-1/mineru/asset?path=images/fig6_1_cyto.png",
		},
	],
	"doc-anat-2": [
		{
			id: "fig-heart",
			docId: "doc-anat-2",
			docSha256: "sha256-anat-2",
			relPath: "images/anat_heart.png",
			pageNo: 112,
			chapter: "脉管系统",
			heading: "心脏",
			caption: "图 11-1 心脏四腔室与瓣膜结构",
			nearbyText: "左心室壁最厚，主动脉瓣防止血液反流。",
			imageUrl: "/api/library/documents/doc-anat-2/mineru/asset?path=images/anat_heart.png",
		},
	],
};

const deps = {
	listDocs: async () => DOCS,
	listFigures: async (docId: string) => FIGURES_BY_DOC[docId] ?? [],
};

describe("Visual Phase 2B Evidence & Retrieval", () => {
	it("decouples bilingual retrieval from questionId and supports 嵴 <-> cristae", () => {
		const groups = extractGeneralBilingualQueryGroups({
			query: "Explain the role of cristae in ATP production",
			selectedText: "嵴",
			chapter: "线粒体超微结构",
		});
		const flat = groups.flat().map((t) => t.toLowerCase());
		assert.ok(flat.includes("cristae"));
		assert.ok(flat.includes("嵴"));

		const ranked = rankGeneralEvidenceCandidates(
			{
				query: "What are cristae?",
				currentPage: 45,
			},
			(FIGURES_BY_DOC["doc-bio-1"] ?? []).map((f) => ({
				id: f.id!,
				docId: f.docId,
				docTitle: "细胞生物学（第5版）",
				docSha256: f.docSha256,
				locatorKind: "figure" as const,
				figureRelPath: f.relPath,
				pageNo: f.pageNo,
				caption: f.caption,
				nearbyText: f.nearbyText ?? "",
				heading: f.heading ?? "",
				sourceLabel: "教材原图" as const,
				imageUrl: f.imageUrl,
			})),
		);
		assert.equal(ranked[0]?.id, "fig-mito");
	});

	it("achieves >= 8/10 relevance on 10 visual questions within authorized scope", async () => {
		const cases: Array<{ query: string; expectedId: string }> = [
			{ query: "线粒体嵴（cristae）有什么作用？", expectedId: "fig-mito" },
			{ query: "ATP synthase F0F1 质子通道怎么工作？", expectedId: "fig-atp" },
			{ query: "Golgi apparatus 高尔基体如何分选蛋白？", expectedId: "fig-golgi" },
			{ query: "粗面内质网 rough endoplasmic reticulum 的功能", expectedId: "fig-er" },
			{ query: "磷脂双分子层 phospholipid bilayer 流动镶嵌模型", expectedId: "fig-membrane" },
			{ query: "nuclear pore complex 核孔复合体", expectedId: "fig-nucleus" },
			{ query: "有丝分裂 mitosis 中期染色体排列", expectedId: "fig-mitosis" },
			{ query: "叶绿体类囊体 thylakoid 光反应", expectedId: "fig-chloro" },
			{ query: "溶酶体 lysosome 酸性水解酶", expectedId: "fig-lyso" },
			{ query: "微管 microtubule 二聚体", expectedId: "fig-cyto" },
		];

		let hits = 0;
		for (const c of cases) {
			const res = await retrieveVisualEvidence(
				{
					query: c.query,
					scope: { mode: "doc", docId: "doc-bio-1" },
					maxResults: 2,
				},
				deps,
			);
			if (res.some((r) => r.id === c.expectedId)) {
				hits++;
			}
			for (const item of res) {
				assert.equal(item.matchBasis, "local_caption_match");
				assert.ok(item.docSha256);
				assert.ok(item.parseVersion);
				assert.ok(item.assetDigest);
			}
		}
		assert.ok(hits >= 8, `Expected >= 8/10 hits, got ${hits}/10`);
	});

	it("returns 0 textbook figures for 5 non-visual / unrelated questions", async () => {
		const nonVisualQueries = [
			"今天天气怎么样？",
			"请帮我制定一个下周复习计划",
			"1 + 1 等于几？",
			"How do I format a bibliography in APA style?",
			"帮我把这段话翻译成英文",
		];
		for (const q of nonVisualQueries) {
			const res = await retrieveVisualEvidence(
				{
					query: q,
					scope: { mode: "course", courseId: "course-bio" },
					maxResults: 2,
				},
				deps,
			);
			assert.equal(res.length, 0, `Expected 0 figures for "${q}", got ${res.length}`);
		}
	});

	it("enforces zero cross-book / unauthorized scope leakage", async () => {
		// Unspecified scope or off -> empty
		const offRes = await retrieveVisualEvidence(
			{ query: "cristae", scope: { mode: "off" } },
			deps,
		);
		assert.equal(offRes.length, 0);

		const noScopeRes = await retrieveVisualEvidence({ query: "cristae" }, deps);
		assert.equal(noScopeRes.length, 0);

		// Requesting heart figure while scoped to doc-bio-1 -> 0
		const wrongBook = await retrieveVisualEvidence(
			{
				query: "左心室主动脉瓣",
				scope: { mode: "doc", docId: "doc-bio-1" },
			},
			deps,
		);
		assert.equal(wrongBook.length, 0);

		// Unauthorized docId not in allowedDocIds -> 0
		const unauth = await retrieveVisualEvidence(
			{
				query: "cristae",
				scope: {
					mode: "doc",
					docId: "doc-bio-1",
					allowedDocIds: ["doc-anat-2"],
				},
			},
			deps,
		);
		assert.equal(unauth.length, 0);
	});

	it("protects English stems and evidence cards with data-lhzh-skip", () => {
		const cardPath = join(
			process.cwd(),
			"components/visual/evidence-card.tsx",
		);
		const content = readFileSync(cardPath, "utf8");
		assert.ok(content.includes('data-lhzh-skip="true"'));
	});

	it("prefers Wikimedia Commons, falls back to Tavily/Brave, and caches locally", async () => {
		const tempCache = mkdtempSync(join(tmpdir(), "lh-web-cache-"));
		try {
			const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

			// 1. Wikimedia Commons primary
			const wikiFetch: typeof fetch = async (input) => {
				const url = String(input);
				if (url.includes("commons.wikimedia.org")) {
					return new Response(
						JSON.stringify({
							query: {
								pages: {
									"123": {
										pageid: 123,
										title: "File:Mitochondrion_cristae.png",
										imageinfo: [
											{
												url: "https://upload.wikimedia.org/mito.png",
												descriptionurl: "https://commons.wikimedia.org/wiki/File:Mito.png",
												mime: "image/png",
											},
										],
									},
								},
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(pngBytes, {
					status: 200,
					headers: { "Content-Type": "image/png" },
				});
			};

			const wikiRes = await searchWebReferenceImages({
				query: "mitochondrion cristae",
				limit: 1,
				fetchFn: wikiFetch,
				cacheDir: tempCache,
			});
			assert.equal(wikiRes.length, 1);
			assert.equal(wikiRes[0]?.sourceKind, "wikimedia");
			assert.ok(wikiRes[0]?.cacheId);
			const cached = await readCachedWebImage(wikiRes[0]!.cacheId!, tempCache);
			assert.ok(cached);
			assert.equal(cached.mimeType, "image/png");

			// 2. Fallback to Tavily when Wikimedia returns empty
			const tavilyFetch: typeof fetch = async (input) => {
				const url = String(input);
				if (url.includes("commons.wikimedia.org")) {
					return new Response(JSON.stringify({ query: { pages: {} } }), {
						status: 200,
					});
				}
				if (url.includes("api.tavily.com")) {
					return new Response(
						JSON.stringify({
							images: [{ url: "https://example.org/cell.jpg", description: "Cell" }],
						}),
						{ status: 200 },
					);
				}
				return new Response(pngBytes, {
					status: 200,
					headers: { "Content-Type": "image/jpeg" },
				});
			};

			const tavilyRes = await searchWebReferenceImages({
				query: "cell",
				limit: 1,
				fetchFn: tavilyFetch,
				tavilyApiKey: "test-tavily-key",
				cacheDir: tempCache,
			});
			assert.equal(tavilyRes.length, 1);
			assert.equal(tavilyRes[0]?.sourceKind, "web_search");
			assert.ok(tavilyRes[0]?.cachedUrl?.startsWith("/api/visual/web-image?id="));
		} finally {
			rmSync(tempCache, { recursive: true, force: true });
		}
	});
});
