import type { QdvlEvidenceCandidate, QdvlSourceLabel } from "./types.ts";

export interface QdvlRawEvidenceCandidate {
	id: string;
	docId: string;
	docTitle: string;
	docSha256: string;
	locatorKind: "figure" | "page";
	figureId?: string;
	figureRelPath?: string;
	pageNo: number | null;
	caption: string;
	nearbyText: string;
	heading: string;
	figureKind?: string;
	sourceLabel: QdvlSourceLabel;
	imageUrl: string;
	pinned?: boolean;
}

/**
 * Rich cell-biology bilingual synonym groups (English <-> Chinese).
 * Each group contains equivalent terms across languages so English stems
 * match Chinese textbook captions/headings and vice versa.
 */
export const BILINGUAL_TERM_ALIASES: Record<string, string[]> = {
	mitochondria: [
		"mitochondria",
		"mitochondrion",
		"mitochondrial",
		"线粒体",
	],
	cristae: [
		"cristae",
		"crista",
		"inner mitochondrial membrane",
		"嵴",
		"线粒体嵴",
		"线粒体内膜",
	],
	mitochondrial_matrix: [
		"mitochondrial matrix",
		"matrix",
		"线粒体基质",
		"基质",
	],
	atp_synthase: [
		"atp synthase",
		"f0f1",
		"f1f0",
		"oxidative phosphorylation",
		"electron transport chain",
		"atp合成酶",
		"atp合酶",
		"氧化磷酸化",
		"电子传递链",
		"呼吸链",
	],
	endoplasmic_reticulum: [
		"endoplasmic reticulum",
		"rough er",
		"smooth er",
		"rer",
		"ser",
		"内质网",
		"粗面内质网",
		"滑面内质网",
		"光面内质网",
	],
	golgi: [
		"golgi",
		"golgi apparatus",
		"golgi body",
		"golgi complex",
		"cis golgi",
		"trans golgi",
		"高尔基体",
		"高尔基复合体",
		"高尔基器",
	],
	lysosome: [
		"lysosome",
		"lysosomal",
		"acid hydrolase",
		"autophagy",
		"溶酶体",
		"酸性水解酶",
		"自噬",
	],
	peroxisome: [
		"peroxisome",
		"peroxisomal",
		"catalase",
		"过氧化物酶体",
		"过氧化氢酶",
	],
	ribosome: [
		"ribosome",
		"ribosomal",
		"rrna",
		"polysome",
		"polyribosome",
		"核糖体",
		"多聚核糖体",
	],
	nucleus: [
		"nucleus",
		"nuclear envelope",
		"nuclear pore",
		"nucleolus",
		"chromatin",
		"nucleoplasm",
		"细胞核",
		"核膜",
		"核孔",
		"核孔复合体",
		"核仁",
		"染色质",
	],
	cytoskeleton: [
		"cytoskeleton",
		"cytoskeletal",
		"细胞骨架",
	],
	microtubule: [
		"microtubule",
		"microtubules",
		"tubulin",
		"centrosome",
		"spindle",
		"kinesin",
		"dynein",
		"微管",
		"微管蛋白",
		"中心体",
		"纺锤体",
		"驱动蛋白",
		"动力蛋白",
	],
	actin: [
		"actin",
		"microfilament",
		"microfilaments",
		"f-actin",
		"g-actin",
		"myosin",
		"肌动蛋白",
		"微丝",
		"肌球蛋白",
	],
	intermediate_filament: [
		"intermediate filament",
		"intermediate filaments",
		"keratin",
		"lamin",
		"vimentin",
		"中间纤维",
		"中间丝",
		"角蛋白",
		"核纤层蛋白",
	],
	plasma_membrane: [
		"plasma membrane",
		"cell membrane",
		"biomembrane",
		"fluid mosaic",
		"细胞膜",
		"质膜",
		"生物膜",
		"流动镶嵌模型",
	],
	phospholipid: [
		"phospholipid",
		"phospholipid bilayer",
		"lipid bilayer",
		"cholesterol",
		"amphipathic",
		"磷脂",
		"磷脂双分子层",
		"脂质双分子层",
		"胆固醇",
		"两亲性",
	],
	membrane_transport: [
		"active transport",
		"passive transport",
		"facilitated diffusion",
		"ion channel",
		"na+/k+ atpase",
		"sodium-potassium pump",
		"endocytosis",
		"exocytosis",
		"phagocytosis",
		"主动运输",
		"被动运输",
		"协助扩散",
		"离子通道",
		"钠钾泵",
		"胞吞",
		"胞吐",
		"吞噬作用",
	],
	cell_junction: [
		"tight junction",
		"adherens junction",
		"desmosome",
		"gap junction",
		"hemidesmosome",
		"紧密连接",
		"黏着连接",
		"桥粒",
		"缝隙连接",
		"半桥粒",
	],
	ecm: [
		"extracellular matrix",
		"collagen",
		"integrin",
		"fibronectin",
		"basal lamina",
		"细胞外基质",
		"胶原蛋白",
		"整合素",
		"纤连蛋白",
		"基膜",
	],
	cell_cycle: [
		"cell cycle",
		"interphase",
		"g1 phase",
		"s phase",
		"g2 phase",
		"m phase",
		"checkpoint",
		"cdk",
		"cyclin",
		"细胞周期",
		"间期",
		"检验点",
		"检查点",
		"周期蛋白",
	],
	mitosis: [
		"mitosis",
		"mitotic",
		"prophase",
		"metaphase",
		"anaphase",
		"telophase",
		"cytokinesis",
		"kinetochore",
		"有丝分裂",
		"前期",
		"中期",
		"后期",
		"末期",
		"胞质分裂",
		"动粒",
	],
	meiosis: [
		"meiosis",
		"meiotic",
		"crossing over",
		"synapsis",
		"homologous chromosome",
		"减数分裂",
		"联会",
		"同源染色体",
		"交叉互换",
	],
	apoptosis: [
		"apoptosis",
		"programmed cell death",
		"caspase",
		"cytochrome c",
		"bcl-2",
		"necrosis",
		"细胞凋亡",
		"程序性细胞死亡",
		"凋亡",
		"细胞色素c",
		"坏死",
	],
	transcription: [
		"transcription",
		"rna polymerase",
		"promoter",
		"mrna",
		"splicing",
		"intron",
		"exon",
		"spliceosome",
		"转录",
		"rna聚合酶",
		"启动子",
		"剪接",
		"内含子",
		"外显子",
		"剪接体",
	],
	translation: [
		"translation",
		"trna",
		"codon",
		"anticodon",
		"polypeptide",
		"protein synthesis",
		"signal peptide",
		"翻译",
		"密码子",
		"反密码子",
		"蛋白质合成",
		"信号肽",
	],
	dna_replication: [
		"dna replication",
		"dna polymerase",
		"helicase",
		"okazaki",
		"leading strand",
		"lagging strand",
		"telomere",
		"telomerase",
		"dna复制",
		"dna聚合酶",
		"解旋酶",
		"冈崎片段",
		"端粒",
		"端粒酶",
	],
	signal_transduction: [
		"signal transduction",
		"gpcr",
		"g protein",
		"rtk",
		"tyrosine kinase",
		"camp",
		"second messenger",
		"mapk",
		"信号转导",
		"g蛋白偶联受体",
		"酪氨酸激酶",
		"第二信使",
	],
	chloroplast: [
		"chloroplast",
		"thylakoid",
		"stroma",
		"grana",
		"photosynthesis",
		"叶绿体",
		"类囊体",
		"叶绿体基质",
		"基粒",
		"光合作用",
	],
	vesicle_trafficking: [
		"vesicle",
		"clathrin",
		"copi",
		"copii",
		"snare",
		"secretory pathway",
		"囊泡",
		"网格蛋白",
		"分泌途径",
		"囊泡运输",
	],
	stem_cell: [
		"stem cell",
		"differentiation",
		"pluripotent",
		"totipotent",
		"干细胞",
		"细胞分化",
		"多能性",
		"全能性",
	],
};

const EN_STOPWORDS = new Set([
	"the",
	"and",
	"for",
	"that",
	"this",
	"with",
	"from",
	"are",
	"was",
	"were",
	"which",
	"what",
	"when",
	"where",
	"who",
	"whom",
	"whose",
	"why",
	"how",
	"not",
	"except",
	"following",
	"statement",
	"statements",
	"true",
	"false",
	"correct",
	"incorrect",
	"most",
	"least",
	"all",
	"none",
	"both",
	"each",
	"every",
	"into",
	"onto",
	"over",
	"under",
	"about",
	"above",
	"below",
	"between",
	"through",
	"during",
	"before",
	"after",
	"does",
	"did",
	"has",
	"have",
	"had",
	"can",
	"could",
	"will",
	"would",
	"should",
	"may",
	"might",
	"must",
	"only",
	"also",
	"such",
	"than",
	"then",
	"there",
	"their",
	"they",
	"them",
	"these",
	"those",
	"its",
	"our",
	"your",
	"cell",
	"cells",
	"cellular",
	"occurs",
	"occur",
	"found",
	"primarily",
	"mainly",
	"responsible",
	"function",
	"structure",
	"process",
]);

function normalizeText(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function isCjk(text: string): boolean {
	return /[\u4e00-\u9fff]/.test(text);
}

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textMatchesTerm(normalizedText: string, term: string): boolean {
	if (!normalizedText || !term) return false;
	const normTerm = term.toLowerCase().trim();
	if (!normTerm) return false;
	if (isCjk(normTerm)) {
		return normalizedText.includes(normTerm);
	}
	// For short English acronyms (<= 3 chars like "er", "cdk", "rtk"), require word boundaries
	if (normTerm.length <= 3) {
		const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normTerm)}(?:$|[^a-z0-9])`, "i");
		return re.test(normalizedText);
	}
	return normalizedText.includes(normTerm);
}

function dedupeTerms(terms: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const t of terms) {
		const cleaned = t.trim();
		if (!cleaned) continue;
		const key = cleaned.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			result.push(cleaned);
		}
	}
	return result;
}

/**
 * Extracts bilingual synonym query groups from a question stem and optional option texts.
 * Each returned group is an array of equivalent terms (English + Chinese aliases).
 * Splitting English and Chinese terms into synonym groups allows English stems
 * to retrieve Chinese textbook figures/captions and vice versa.
 */
export function extractBilingualQueryGroups(
	stem: string,
	optionTexts?: string[],
	customAliases?: Record<string, string[]>,
): string[][] {
	const combinedRaw = [stem, ...(optionTexts ?? [])].filter(Boolean).join(" ");
	const normalizedStem = normalizeText(stem);
	const normalizedCombined = normalizeText(combinedRaw);
	if (!normalizedCombined) return [];

	const groups: string[][] = [];
	const matchedConceptKeys = new Set<string>();
	const coveredTokens = new Set<string>();

	const allAliasSets: Array<[string, string[]]> = [
		...Object.entries(BILINGUAL_TERM_ALIASES),
		...Object.entries(customAliases ?? {}),
	];

	// 1. Match known bilingual synonym groups (stem matches first, then options)
	const checkMatches = (targetText: string) => {
		for (const [conceptKey, aliases] of allAliasSets) {
			if (matchedConceptKeys.has(conceptKey)) continue;
			const matched = aliases.some((alias) => textMatchesTerm(targetText, alias));
			if (matched) {
				matchedConceptKeys.add(conceptKey);
				const deduped = dedupeTerms(aliases);
				groups.push(deduped);
				for (const a of deduped) {
					coveredTokens.add(a.toLowerCase());
					for (const part of a.toLowerCase().split(/\s+/)) {
						if (part.length >= 3) coveredTokens.add(part);
					}
				}
			}
		}
	};

	checkMatches(normalizedStem);
	if (optionTexts && optionTexts.length > 0) {
		checkMatches(normalizedCombined);
	}

	// 2. Extract remaining salient English tokens from stem (and options if few groups)
	const extractEnTokens = (text: string, limit: number) => {
		const tokens = text.match(/[a-z][a-z0-9+/.-]{2,}/gi) ?? [];
		let added = 0;
		for (const rawTok of tokens) {
			if (added >= limit) break;
			const tok = rawTok.toLowerCase().replace(/^[.-]+|[.-]+$/g, "");
			if (tok.length < 3) continue;
			if (EN_STOPWORDS.has(tok) || coveredTokens.has(tok)) continue;
			coveredTokens.add(tok);
			groups.push([tok]);
			added++;
		}
	};

	// 3. Extract remaining salient Chinese tokens (2-6 CJK chars) from stem
	const extractZhTokens = (text: string, limit: number) => {
		const matches = text.match(/[\u4e00-\u9fff]{2,8}/g) ?? [];
		let added = 0;
		for (const tok of matches) {
			if (added >= limit) break;
			if (coveredTokens.has(tok)) continue;
			coveredTokens.add(tok);
			groups.push([tok]);
			added++;
		}
	};

	extractEnTokens(normalizedStem, 6);
	extractZhTokens(stem, 6);

	if (groups.length < 3 && optionTexts && optionTexts.length > 0) {
		const optJoined = optionTexts.join(" ");
		extractEnTokens(normalizeText(optJoined), 4);
		extractZhTokens(optJoined, 4);
	}

	return groups;
}

function scoreFieldAgainstGroups(
	fieldText: string,
	queryGroups: readonly string[][],
): { score: number; matchedTerms: string[] } {
	if (!fieldText || queryGroups.length === 0) {
		return { score: 0, matchedTerms: [] };
	}
	const norm = normalizeText(fieldText);
	const matchedTerms: string[] = [];
	let matchedGroups = 0;

	for (const group of queryGroups) {
		let hitTerm: string | null = null;
		for (const term of group) {
			if (textMatchesTerm(norm, term)) {
				hitTerm = term;
				break;
			}
		}
		if (hitTerm) {
			matchedGroups++;
			matchedTerms.push(hitTerm);
		}
	}

	if (matchedGroups === 0) return { score: 0, matchedTerms: [] };
	// Coverage ratio with mild saturation boost so matching 2+ distinct groups scores strongly
	const ratio = matchedGroups / queryGroups.length;
	const boost = matchedGroups >= 2 ? Math.min(0.15, (matchedGroups - 1) * 0.05) : 0;
	return {
		score: Math.min(1, ratio + boost),
		matchedTerms,
	};
}

function scoreFigureKind(
	locatorKind: "figure" | "page",
	figureKind?: string,
	caption?: string,
): number {
	const kindText = `${figureKind ?? ""} ${caption ?? ""}`.toLowerCase();
	if (locatorKind === "figure") {
		if (
			/(?:diagram|schematic|illustration|micrograph|em|model|pathway|structure|结构图|示意图|电镜|模式图|通路图|图\s*\d)/i.test(
				kindText,
			)
		) {
			return 1.0;
		}
		if (/(?:table|表格|表\s*\d)/i.test(kindText)) {
			return 0.7;
		}
		return 0.65;
	}
	// Original PDF page fallback
	return 0.35;
}

function scoreTraceability(candidate: QdvlRawEvidenceCandidate): number {
	let score = 0;
	if (candidate.docSha256) score += 0.35;
	if (candidate.locatorKind === "figure" && candidate.figureRelPath) {
		score += 0.35;
	} else if (candidate.pageNo !== null && candidate.pageNo !== undefined) {
		score += 0.3;
	}
	switch (candidate.sourceLabel) {
		case "教材原图":
		case "教材原页":
			score += 0.3;
			break;
		case "课件":
			score += 0.25;
			break;
		case "用户补充":
			score += 0.2;
			break;
		case "暂缺":
			score += 0.0;
			break;
	}
	return Math.min(1, score);
}

/**
 * Weighted fusion scoring & ranking of evidence candidates:
 * - caption: 35%
 * - nearbyText: 25%
 * - heading: 15%
 * - figureKind: 15%
 * - traceability: 10%
 * Deduplicates by docSha256 + figureRelPath/pageNo. Pinned candidates always rank first.
 */
export function scoreAndRankEvidenceCandidates(
	queryGroups: string[][],
	rawCandidates: QdvlRawEvidenceCandidate[],
): QdvlEvidenceCandidate[] {
	const scored: QdvlEvidenceCandidate[] = rawCandidates.map((cand) => {
		const cap = scoreFieldAgainstGroups(cand.caption, queryGroups);
		const nearby = scoreFieldAgainstGroups(cand.nearbyText, queryGroups);
		const head = scoreFieldAgainstGroups(cand.heading, queryGroups);
		const kindScore = scoreFigureKind(
			cand.locatorKind,
			cand.figureKind,
			cand.caption,
		);
		const traceScore = scoreTraceability(cand);

		const textMatchPresent =
			cap.score > 0 || nearby.score > 0 || head.score > 0;

		// Weighted fusion (35% caption, 25% nearbyText, 15% heading, 15% figureKind, 10% traceability)
		// If zero text matches and not pinned, dampen structural scores so non-matching figures stay low
		const structuralScale = textMatchPresent || cand.pinned ? 1 : 0.3;
		const rawScore =
			cap.score * 0.35 +
			nearby.score * 0.25 +
			head.score * 0.15 +
			kindScore * 0.15 * structuralScale +
			traceScore * 0.1 * structuralScale;

		const score = Math.round(Math.min(1, rawScore) * 1000) / 1000;

		const reasons: string[] = [];
		if (cand.pinned) reasons.push("用户固定证据");
		if (cap.matchedTerms.length > 0) {
			reasons.push(`图注命中: ${cap.matchedTerms.slice(0, 3).join(", ")}`);
		}
		if (nearby.matchedTerms.length > 0) {
			reasons.push(`正文命中: ${nearby.matchedTerms.slice(0, 3).join(", ")}`);
		}
		if (head.matchedTerms.length > 0) {
			reasons.push(`章节命中: ${head.matchedTerms.slice(0, 3).join(", ")}`);
		}
		if (reasons.length === 0) {
			reasons.push(
				cand.locatorKind === "figure" ? "同课程教材配图" : "同课程教材原页",
			);
		}

		const confidence: "high" | "medium" | "low" =
			cand.pinned || score >= 0.55
				? "high"
				: score >= 0.28
					? "medium"
					: "low";

		return {
			id: cand.id,
			docId: cand.docId,
			docTitle: cand.docTitle,
			docSha256: cand.docSha256,
			locatorKind: cand.locatorKind,
			...(cand.figureId !== undefined ? { figureId: cand.figureId } : {}),
			...(cand.figureRelPath !== undefined
				? { figureRelPath: cand.figureRelPath }
				: {}),
			pageNo: cand.pageNo,
			caption: cand.caption,
			nearbyText: cand.nearbyText,
			heading: cand.heading,
			sourceLabel: cand.sourceLabel,
			score,
			confidence,
			reasons,
			imageUrl: cand.imageUrl,
			...(cand.pinned !== undefined ? { pinned: cand.pinned } : {}),
		};
	});

	// Deduplicate by docSha256 + figureRelPath (for figures) or pageNo (for pages)
	const dedupMap = new Map<string, QdvlEvidenceCandidate>();
	for (const item of scored) {
		const locatorPart =
			item.locatorKind === "figure" && item.figureRelPath
				? `fig:${item.figureRelPath}`
				: item.pageNo !== null
					? `page:${item.pageNo}`
					: `id:${item.id}`;
		const key = `${item.docSha256 || item.docId}::${locatorPart}`;
		const existing = dedupMap.get(key);
		if (!existing) {
			dedupMap.set(key, item);
		} else {
			const mergedPinned = Boolean(existing.pinned || item.pinned);
			const winner =
				item.pinned && !existing.pinned
					? item
					: existing.pinned && !item.pinned
						? existing
						: item.score > existing.score
							? item
							: existing;
			dedupMap.set(key, {
				...winner,
				...(mergedPinned ? { pinned: true, confidence: "high" } : {}),
			});
		}
	}

	const unique = [...dedupMap.values()];
	unique.sort((a, b) => {
		const aPinned = a.pinned ? 1 : 0;
		const bPinned = b.pinned ? 1 : 0;
		if (aPinned !== bPinned) return bPinned - aPinned;
		if (a.score !== b.score) return b.score - a.score;
		const aPage = a.pageNo ?? Number.MAX_SAFE_INTEGER;
		const bPage = b.pageNo ?? Number.MAX_SAFE_INTEGER;
		if (aPage !== bPage) return aPage - bPage;
		return a.id.localeCompare(b.id);
	});

	return unique;
}

export interface GeneralEvidenceQuery {
	query: string;
	selectedText?: string;
	currentPage?: number | null;
	chapter?: string;
	terms?: string[];
	customAliases?: Record<string, string[]>;
	maxResults?: number;
}

/**
 * Decoupled bilingual query group extractor for general Q&A, text selection,
 * current page, chapter context, and explicit bilingual terms (e.g. 嵴 <-> cristae).
 */
export function extractGeneralBilingualQueryGroups(
	input: GeneralEvidenceQuery,
): string[][] {
	const primary = [input.query, input.selectedText].filter(Boolean).join(" ");
	const contextParts = [input.chapter, ...(input.terms ?? [])].filter(
		(v): v is string => Boolean(v && v.trim()),
	);
	return extractBilingualQueryGroups(
		primary,
		contextParts.length > 0 ? contextParts : undefined,
		input.customAliases,
	);
}

/**
 * Decoupled evidence ranking for general Q&A / companion reading without requiring a questionId.
 * Applies optional proximity boost for currentPage and chapter context.
 */
export function rankGeneralEvidenceCandidates(
	input: GeneralEvidenceQuery,
	rawCandidates: QdvlRawEvidenceCandidate[],
): QdvlEvidenceCandidate[] {
	const queryGroups = extractGeneralBilingualQueryGroups(input);
	const ranked = scoreAndRankEvidenceCandidates(queryGroups, rawCandidates);

	const hasPageContext =
		typeof input.currentPage === "number" && Number.isFinite(input.currentPage);
	const normalizedChapter = input.chapter ? normalizeText(input.chapter) : "";

	if (!hasPageContext && !normalizedChapter) {
		return typeof input.maxResults === "number"
			? ranked.slice(0, Math.max(0, input.maxResults))
			: ranked;
	}

	const boosted = ranked.map((cand) => {
		let bonus = 0;
		const reasons = [...cand.reasons];
		if (hasPageContext && cand.pageNo !== null) {
			const diff = Math.abs(cand.pageNo - (input.currentPage as number));
			if (diff === 0) {
				bonus += 0.12;
				reasons.push("当前页命中");
			} else if (diff <= 2) {
				bonus += 0.05;
				reasons.push("邻近页命中");
			}
		}
		if (normalizedChapter && cand.heading) {
			const normHeading = normalizeText(cand.heading);
			if (
				normHeading.includes(normalizedChapter) ||
				normalizedChapter.includes(normHeading)
			) {
				bonus += 0.08;
				if (!reasons.some((r) => r.startsWith("章节命中"))) {
					reasons.push(`章节匹配: ${cand.heading}`);
				}
			}
		}
		if (bonus === 0) return cand;
		const score = Math.round(Math.min(1, cand.score + bonus) * 1000) / 1000;
		const confidence: "high" | "medium" | "low" =
			cand.pinned || score >= 0.55
				? "high"
				: score >= 0.28
					? "medium"
					: "low";
		return { ...cand, score, confidence, reasons };
	});

	boosted.sort((a, b) => {
		const aPinned = a.pinned ? 1 : 0;
		const bPinned = b.pinned ? 1 : 0;
		if (aPinned !== bPinned) return bPinned - aPinned;
		if (a.score !== b.score) return b.score - a.score;
		const aPage = a.pageNo ?? Number.MAX_SAFE_INTEGER;
		const bPage = b.pageNo ?? Number.MAX_SAFE_INTEGER;
		if (aPage !== bPage) return aPage - bPage;
		return a.id.localeCompare(b.id);
	});

	return typeof input.maxResults === "number"
		? boosted.slice(0, Math.max(0, input.maxResults))
		: boosted;
}
