import type {
	QdvlClaim,
	QdvlClaimKind,
	QdvlImportAnomaly,
	QdvlImportCounts,
	QdvlImportPreview,
	QdvlOption,
	QdvlParsedQuestion,
	QdvlQuestionStatus,
	QdvlQuestionType,
} from "./types.ts";

export interface IndependentAnswerEntry {
	section: string;
	originalNo: string;
	rawKey: string;
	rationale: string;
}

/**
 * Pure, browser-safe 64-bit FNV-1a hash returning a stable 16-char lowercase hex string.
 * Zero Node builtins.
 */
export function computeStableFingerprint(text: string): string {
	const normalized = text.replace(/\r\n?/g, "\n").trim();
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < normalized.length; i++) {
		const code = normalized.charCodeAt(i);
		// Mix both bytes of UTF-16 code unit for full CJK/Unicode sensitivity
		hash ^= BigInt(code & 0xff);
		hash = (hash * prime) & mask;
		if (code > 0xff) {
			hash ^= BigInt((code >> 8) & 0xff);
			hash = (hash * prime) & mask;
		}
	}
	return hash.toString(16).padStart(16, "0");
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/;
const SECTION_LINE_RE =
	/^\s*(?:\*\*)?(?:Part\s+[IVX\d]+|Section\s+[A-Z\d]+|第[一二三四五六七八九十\d]+[部分节章])\b[:：\s\-—]*(.*)$/i;
const QUESTION_START_RE =
	/^\s*(?:\*\*)?(?:(?:Q|Question)\s*)?(\d{1,4})\s*(?:[.)、．:：])(?:\*\*)?\s*(.*)$/i;
const OPTION_LINE_RE =
	/^\s*(?:[-*+]\s*)?(?:\*\*)?(?:\(([A-Ha-h])\)|([A-Ha-h])\s*[.)、．:：])(?:\*\*)?\s+(.*)$/;
const INLINE_ANSWER_LINE_RE =
	/^\s*(?:\*\*)?(?:Answer|Ans|Key|Correct\s*Answer|参考答案|标准答案|答案|【答案】)(?:\*\*)?\s*[:：]?\s*(.+?)\s*$/i;
const RATIONALE_LINE_RE =
	/^\s*(?:\*\*)?(?:Explanation|Rationale|Reason|Note|解析|答案解析|说明|【解析】)(?:\*\*)?\s*[:：]?\s*(.+?)\s*$/i;
const TF_HINT_RE =
	/(?:\(\s*(?:T\s*\/\s*F|True\s*\/\s*False|True\s+or\s+False|对\s*\/\s*错|√\s*\/\s*×)\s*\)|（\s*(?:T\s*\/\s*F|True\s*\/\s*False|对\s*\/\s*错|√\s*\/\s*×)\s*）|\bTrue\s+or\s+False\b|判断题|是非题)/i;

const TRUE_TOKENS = new Set(["T", "TRUE", "√", "✓", "对", "正确", "是", "YES"]);
const FALSE_TOKENS = new Set(["F", "FALSE", "×", "✗", "错", "错误", "否", "NO"]);

function normalizeSectionKey(section: string): string {
	return section.trim().toLowerCase().replace(/\s+/g, " ");
}

function isTrueFalseSection(section: string): boolean {
	return /(?:true\s*\/?\s*false|true\s+or\s+false|\bt\s*\/\s*f\b|判断题|是非题)/i.test(
		section,
	);
}

function makeTrueFalseOptions(trueText = "True", falseText = "False"): QdvlOption[] {
	return [
		{ id: "opt_T", label: "T", text: trueText, position: 0 },
		{ id: "opt_F", label: "F", text: falseText, position: 1 },
	];
}

function isTrueFalseRawKey(rawKey: string): boolean {
	const cleaned = rawKey.trim().replace(/^[(（【\[]+|[)）】\]]+$/g, "").trim();
	const upper = cleaned.toUpperCase();
	return TRUE_TOKENS.has(upper) || FALSE_TOKENS.has(upper);
}

function parseTrueFalseOptionLine(line: string): { isTrue: boolean; text: string } | null {
	const m = line.match(
		/^\s*(?:[-*+]\s*)?(?:\*\*)?(True|False|T|F|√|×|对|错)(?:\*\*)?(?:\s*[.)、．:：]\s*(.*))?$/i,
	);
	if (!m) return null;
	const token = (m[1] ?? "").toUpperCase();
	const rest = (m[2] ?? "").trim();
	if (TRUE_TOKENS.has(token)) {
		return { isTrue: true, text: rest || m[1] || "True" };
	}
	if (FALSE_TOKENS.has(token)) {
		return { isTrue: false, text: rest || m[1] || "False" };
	}
	return null;
}

function tryExtractInlineOptions(line: string): QdvlOption[] | null {
	// Matches inline options on one line like: "A. foo   B. bar   C. baz   D. qux"
	const matches = [...line.matchAll(/(?:^|\s{2,}|\t)(?:\(([A-H])\)|([A-H])[.)、．])\s+/g)];
	if (matches.length < 2) return null;
	const options: QdvlOption[] = [];
	for (let i = 0; i < matches.length; i++) {
		const cur = matches[i];
		if (!cur || cur.index === undefined) continue;
		const label = (cur[1] ?? cur[2] ?? "").toUpperCase();
		const textStart = cur.index + cur[0].length;
		const next = matches[i + 1];
		const textEnd = next && next.index !== undefined ? next.index : line.length;
		const text = line.slice(textStart, textEnd).trim();
		options.push({
			id: `opt_${label}`,
			label,
			text,
			position: options.length,
		});
	}
	// Ensure labels start with A and are distinct
	const labels = new Set(options.map((o) => o.label));
	if (options.length < 2 || labels.size !== options.length || !labels.has("A")) {
		return null;
	}
	return options;
}

function parseRawKeyAndRationale(value: string): { rawKey: string; rationale: string } {
	const trimmed = value.trim();
	// Split on em-dash / double-dash / pipe / " - " / " — " / "：" / ";" / "(" rationale
	const sepMatch = trimmed.match(/^([^\s—–|;()（）]+(?:\s*[,，/&+]\s*[A-Za-z√×对错]+)*)\s*(?:[—–|;]| - |\s+[(（](.+)[)）]|\s+(?:because|解析[:：]?|说明[:：]?)\s*(.*))(.*)$/i);
	if (sepMatch) {
		const rawKey = (sepMatch[1] ?? "").trim();
		const parenRat = (sepMatch[2] ?? "").trim();
		const kwRat = (sepMatch[3] ?? "").trim();
		const tail = (sepMatch[4] ?? "").trim();
		const rationale = [parenRat, kwRat, tail].filter(Boolean).join(" ").trim();
		return { rawKey, rationale };
	}
	// Simple "B some explanation"
	const spaceMatch = trimmed.match(/^([A-Ha-h]{1,5}|True|False|T|F|√|×|对|错|正确|错误)(?:\s+(.+))?$/i);
	if (spaceMatch) {
		return {
			rawKey: (spaceMatch[1] ?? "").trim(),
			rationale: (spaceMatch[2] ?? "").trim(),
		};
	}
	return { rawKey: trimmed, rationale: "" };
}

function resolveKeyToOptionIds(
	rawKey: string,
	type: QdvlQuestionType,
	options: readonly QdvlOption[],
): {
	optionIds: string[];
	outOfRange: boolean;
	multipleAnswers: boolean;
} {
	const cleaned = rawKey
		.trim()
		.replace(/^[(（【\[]+|[)）】\]]+$/g, "")
		.trim();
	if (!cleaned) {
		return { optionIds: [], outOfRange: true, multipleAnswers: false };
	}

	const upper = cleaned.toUpperCase();
	const validIds = new Set(options.map((o) => o.id));

	if (type === "true_false") {
		if (TRUE_TOKENS.has(upper)) {
			return {
				optionIds: validIds.has("opt_T") ? ["opt_T"] : [],
				outOfRange: !validIds.has("opt_T"),
				multipleAnswers: false,
			};
		}
		if (FALSE_TOKENS.has(upper)) {
			return {
				optionIds: validIds.has("opt_F") ? ["opt_F"] : [],
				outOfRange: !validIds.has("opt_F"),
				multipleAnswers: false,
			};
		}
		return { optionIds: [], outOfRange: true, multipleAnswers: false };
	}

	// MCQ: accept single letter "B", delimited "A, C" / "A/B" / "A、C", or concatenated "AC" / "BD"
	const letters: string[] = [];
	const delimited = upper.split(/[\s,，、/&+]+/).filter(Boolean);
	if (delimited.length > 1 && delimited.every((tok) => /^[A-Z]$/.test(tok))) {
		letters.push(...delimited);
	} else if (/^[A-Z]+$/.test(upper)) {
		for (const ch of upper) {
			letters.push(ch);
		}
	} else {
		// Check if it's a T/F token applied to an MCQ whose options are True/False
		if (TRUE_TOKENS.has(upper) || FALSE_TOKENS.has(upper)) {
			const wantTrue = TRUE_TOKENS.has(upper);
			const matched = options.find((o) => {
				const t = o.text.trim().toUpperCase();
				return wantTrue ? TRUE_TOKENS.has(t) : FALSE_TOKENS.has(t);
			});
			if (matched) {
				return {
					optionIds: [matched.id],
					outOfRange: false,
					multipleAnswers: false,
				};
			}
		}
		return { optionIds: [], outOfRange: true, multipleAnswers: false };
	}

	const uniqueLetters = [...new Set(letters)];
	const optionIds: string[] = [];
	let outOfRange = false;
	for (const letter of uniqueLetters) {
		const optId = `opt_${letter}`;
		if (validIds.has(optId)) {
			optionIds.push(optId);
		} else {
			outOfRange = true;
		}
	}

	return {
		optionIds,
		outOfRange,
		multipleAnswers: uniqueLetters.length > 1,
	};
}

interface RawQuestionBlock {
	section: string;
	originalNo: string;
	lineStart: number;
	lineEnd: number;
	lines: string[];
	unnumbered?: boolean;
}

function splitMarkdownIntoBlocks(rawMarkdown: string): RawQuestionBlock[] {
	const normalized = rawMarkdown.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const blocks: RawQuestionBlock[] = [];
	let currentSection = "";
	let current: RawQuestionBlock | null = null;
	let orphanLines: { lineNo: number; text: string }[] = [];

	const flushOrphans = () => {
		const nonEmpty = orphanLines.filter((l) => l.text.trim().length > 0);
		if (nonEmpty.length > 0) {
			// Only emit an unparsed block if it looks like content (e.g. has option markers or > 1 non-empty line or question mark)
			const joined = nonEmpty.map((l) => l.text).join("\n");
			const looksLikeBrokenQuestion =
				nonEmpty.some((l) => OPTION_LINE_RE.test(l.text)) ||
				/[?？]/.test(joined) ||
				INLINE_ANSWER_LINE_RE.test(joined);
			if (looksLikeBrokenQuestion) {
				blocks.push({
					section: currentSection,
					originalNo: "",
					lineStart: nonEmpty[0]!.lineNo,
					lineEnd: nonEmpty[nonEmpty.length - 1]!.lineNo,
					lines: orphanLines.map((l) => l.text),
					unnumbered: true,
				});
			}
		}
		orphanLines = [];
	};

	const flushCurrent = () => {
		if (!current) return;
		// Trim trailing blank lines from block while keeping accurate lineEnd
		while (
			current.lines.length > 0 &&
			current.lines[current.lines.length - 1]!.trim() === ""
		) {
			current.lines.pop();
			current.lineEnd--;
		}
		if (current.lines.length > 0) {
			blocks.push(current);
		}
		current = null;
	};

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx] ?? "";
		const lineNo = idx + 1;

		// Check heading
		const headingMatch = line.match(HEADING_RE);
		if (headingMatch) {
			flushCurrent();
			flushOrphans();
			currentSection = (headingMatch[2] ?? "").trim();
			continue;
		}

		// Check Part/Section standalone header (only when not currently inside an option list)
		if (!OPTION_LINE_RE.test(line) && SECTION_LINE_RE.test(line) && !QUESTION_START_RE.test(line)) {
			flushCurrent();
			flushOrphans();
			currentSection = line.replace(/\*\*/g, "").trim();
			continue;
		}

		// Check numbered question start
		const qMatch = line.match(QUESTION_START_RE);
		if (qMatch) {
			flushCurrent();
			flushOrphans();
			current = {
				section: currentSection,
				originalNo: String(Number.parseInt(qMatch[1] ?? "0", 10)),
				lineStart: lineNo,
				lineEnd: lineNo,
				lines: [line],
			};
			continue;
		}

		if (current) {
			current.lines.push(line);
			current.lineEnd = lineNo;
		} else {
			orphanLines.push({ lineNo, text: line });
		}
	}

	flushCurrent();
	flushOrphans();
	return blocks;
}

function parseSingleBlock(block: RawQuestionBlock): QdvlParsedQuestion {
	const raw = block.lines.join("\n");
	const fingerprint = computeStableFingerprint(
		`${normalizeSectionKey(block.section)}|${block.originalNo}|${raw}`,
	);

	if (block.unnumbered) {
		return {
			fingerprint,
			section: block.section,
			originalNo: "",
			lineStart: block.lineStart,
			lineEnd: block.lineEnd,
			raw,
			stem: raw.trim(),
			type: "unknown",
			options: [],
			claims: [],
			status: "unparsed",
			statusReason: "Unnumbered or malformed question block",
		};
	}

	const stemLines: string[] = [];
	const options: QdvlOption[] = [];
	const tfParsedOptions: { isTrue: boolean; text: string }[] = [];
	let inlineRawKey = "";
	let inlineRationaleLines: string[] = [];
	let inOptions = false;
	let inRationale = false;

	for (let i = 0; i < block.lines.length; i++) {
		let line = block.lines[i] ?? "";
		if (i === 0) {
			// Strip leading question number prefix from stem while preserving all stem text verbatim
			const m = line.match(QUESTION_START_RE);
			if (m) {
				line = m[2] ?? "";
			}
		}

		const ansMatch = line.match(INLINE_ANSWER_LINE_RE);
		if (ansMatch) {
			const parsed = parseRawKeyAndRationale(ansMatch[1] ?? "");
			inlineRawKey = parsed.rawKey;
			if (parsed.rationale) {
				inlineRationaleLines.push(parsed.rationale);
			}
			inRationale = true;
			continue;
		}

		const ratMatch = line.match(RATIONALE_LINE_RE);
		if (ratMatch) {
			const text = (ratMatch[1] ?? "").trim();
			if (text) inlineRationaleLines.push(text);
			inRationale = true;
			continue;
		}

		if (inRationale) {
			if (line.trim()) {
				inlineRationaleLines.push(line.trim());
			}
			continue;
		}

		const optMatch = line.match(OPTION_LINE_RE);
		if (optMatch) {
			// Check if this single line actually packs multiple inline options (A. ... B. ... C. ...)
			const inlineOpts = tryExtractInlineOptions(line);
			if (inlineOpts && options.length === 0) {
				options.push(...inlineOpts);
				inOptions = true;
				continue;
			}
			const label = (optMatch[1] ?? optMatch[2] ?? "").toUpperCase();
			const text = (optMatch[3] ?? "").trim();
			options.push({
				id: `opt_${label}`,
				label,
				text,
				position: options.length,
			});
			inOptions = true;
			continue;
		}

		// Check explicit True/False option lines (when no A-H options yet)
		if (options.length === 0 && i > 0) {
			const tfOpt = parseTrueFalseOptionLine(line);
			if (tfOpt) {
				tfParsedOptions.push(tfOpt);
				inOptions = true;
				continue;
			}
		}

		if (inOptions && options.length > 0) {
			if (line.trim()) {
				const last = options[options.length - 1]!;
				last.text = `${last.text}\n${line.trim()}`.trim();
			}
		} else {
			stemLines.push(line);
		}
	}

	let stem = stemLines.join("\n").trim();

	// Also detect inline answer in parentheses at end of stem if none found on its own line
	if (!inlineRawKey) {
		const trailingAns = stem.match(
			/\s*[(（]\s*(?:Answer|Ans|Key|答案)\s*[:：]\s*([^)）]+)\s*[)）]\s*$/i,
		);
		if (trailingAns) {
			const parsed = parseRawKeyAndRationale(trailingAns[1] ?? "");
			inlineRawKey = parsed.rawKey;
			if (parsed.rationale) inlineRationaleLines.push(parsed.rationale);
			stem = stem.slice(0, trailingAns.index).trim();
		}
	}

	// Determine question type & options
	let type: QdvlQuestionType = "unknown";
	let finalOptions: QdvlOption[] = options;

	if (options.length >= 2) {
		type = "mcq";
	} else if (options.length === 1) {
		type = "mcq";
	} else if (tfParsedOptions.length >= 2) {
		type = "true_false";
		const trueOpt = tfParsedOptions.find((o) => o.isTrue);
		const falseOpt = tfParsedOptions.find((o) => !o.isTrue);
		finalOptions = makeTrueFalseOptions(
			trueOpt?.text ?? "True",
			falseOpt?.text ?? "False",
		);
	} else if (
		TF_HINT_RE.test(stem) ||
		isTrueFalseSection(block.section) ||
		(inlineRawKey && isTrueFalseRawKey(inlineRawKey))
	) {
		type = "true_false";
		finalOptions = makeTrueFalseOptions();
	}

	// Build inline claim if present
	const claims: QdvlClaim[] = [];
	let status: QdvlQuestionStatus = "practice_only";
	let statusReason: string | undefined;

	if (!stem) {
		status = "unparsed";
		statusReason = "Empty question stem";
	} else if (type === "mcq" && finalOptions.length < 2) {
		status = "needs_review";
		statusReason = "Fewer than 2 options";
	} else if (type === "unknown") {
		status = "unparsed";
		statusReason = "Could not detect MCQ options or True/False format";
	}

	if (inlineRawKey) {
		const resolved = resolveKeyToOptionIds(inlineRawKey, type, finalOptions);
		claims.push({
			id: `claim_inline_${computeStableFingerprint(`${fingerprint}|inline|${inlineRawKey}`).slice(0, 8)}`,
			kind: "inline_key",
			rawKey: inlineRawKey,
			optionIds: resolved.optionIds,
			rationale: inlineRationaleLines.join("\n").trim(),
			section: block.section,
			originalNo: block.originalNo,
		});
		if (status !== "unparsed") {
			if (resolved.outOfRange) {
				status = "needs_review";
				statusReason = `Inline key "${inlineRawKey}" is out of range`;
			} else if (resolved.multipleAnswers) {
				status = "needs_review";
				statusReason = `Inline key "${inlineRawKey}" has multiple answers`;
			} else if (status !== "needs_review" && resolved.optionIds.length === 1) {
				status = "gradable";
				statusReason = undefined;
			}
		}
	} else if (status === "practice_only") {
		statusReason = "Missing answer key";
	}

	return {
		fingerprint,
		section: block.section,
		originalNo: block.originalNo,
		lineStart: block.lineStart,
		lineEnd: block.lineEnd,
		raw,
		stem,
		type,
		options: finalOptions,
		claims,
		status,
		statusReason,
	};
}

export function parseMarkdownQuestionBank(
	rawMarkdown: string,
	_opts?: { declaredCount?: number },
): QdvlParsedQuestion[] {
	const blocks = splitMarkdownIntoBlocks(rawMarkdown);
	return blocks.map((block) => parseSingleBlock(block));
}

export function parseIndependentAnswerSheet(
	rawMarkdown: string,
	_kind: "school_key" | "personal_review",
): IndependentAnswerEntry[] {
	const normalized = rawMarkdown.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const entries: IndependentAnswerEntry[] = [];
	let currentSection = "";

	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] ?? "").trim();
		if (!line) continue;

		// Heading
		const headingMatch = line.match(HEADING_RE);
		if (headingMatch) {
			currentSection = (headingMatch[2] ?? "").trim();
			continue;
		}
		if (SECTION_LINE_RE.test(line) && !/^\d+\s*[.)、．:：\-]/.test(line)) {
			currentSection = line.replace(/\*\*/g, "").trim();
			continue;
		}

		// Markdown table row: | 1 | B | rationale |
		if (line.startsWith("|") && line.endsWith("|")) {
			const cells = line
				.slice(1, -1)
				.split("|")
				.map((c) => c.trim());
			if (cells.length >= 2 && /^\d{1,4}$/.test(cells[0] ?? "")) {
				const originalNo = String(Number.parseInt(cells[0]!, 10));
				const rawKey = (cells[1] ?? "").replace(/\*\*/g, "").trim();
				const rationale = cells.slice(2).join(" | ").trim();
				if (rawKey) {
					entries.push({
						section: currentSection,
						originalNo,
						rawKey,
						rationale,
					});
				}
			}
			continue;
		}

		// Compact multi-entry row: e.g. "1. A  2. B  3. C  4. D" or "1-A 2-B 3-C"
		const compactMatches = [
			...line.matchAll(
				/(?:^|[\s,;，；]+)(?:Q)?(\d{1,4})\s*[.)、．:：\-]\s*([A-Ha-h]{1,5}|True|False|T|F|√|×|对|错)(?=$|[\s,;，；])/gi,
			),
		];
		if (compactMatches.length >= 2) {
			for (const m of compactMatches) {
				entries.push({
					section: currentSection,
					originalNo: String(Number.parseInt(m[1] ?? "0", 10)),
					rawKey: (m[2] ?? "").trim(),
					rationale: "",
				});
			}
			continue;
		}

		// Single answer line: "1. B — explanation" / "Q1: True (reason)"
		const singleMatch = line.match(
			/^(?:\*\*)?(?:(?:Q|Question)\s*)?(\d{1,4})\s*(?:[.)、．:：\-])(?:\*\*)?\s*(.+)$/i,
		);
		if (singleMatch) {
			const originalNo = String(Number.parseInt(singleMatch[1] ?? "0", 10));
			const body = (singleMatch[2] ?? "").replace(/\*\*/g, "").trim();
			const { rawKey, rationale } = parseRawKeyAndRationale(body);
			if (rawKey) {
				entries.push({
					section: currentSection,
					originalNo,
					rawKey,
					rationale,
				});
			}
			continue;
		}

		// Rationale continuation line for previous entry
		if (entries.length > 0) {
			const ratMatch = line.match(RATIONALE_LINE_RE);
			if (ratMatch) {
				const text = (ratMatch[1] ?? "").trim();
				if (text) {
					const prev = entries[entries.length - 1]!;
					prev.rationale = prev.rationale ? `${prev.rationale}\n${text}` : text;
				}
			}
		}
	}

	return entries;
}

function indexAnswerEntries(
	entries: readonly IndependentAnswerEntry[],
): {
	bySectionAndNo: Map<string, IndependentAnswerEntry[]>;
	byNoOnly: Map<string, IndependentAnswerEntry[]>;
} {
	const bySectionAndNo = new Map<string, IndependentAnswerEntry[]>();
	const byNoOnly = new Map<string, IndependentAnswerEntry[]>();
	for (const entry of entries) {
		const secKey = `${normalizeSectionKey(entry.section)}::${entry.originalNo}`;
		const secList = bySectionAndNo.get(secKey);
		if (secList) secList.push(entry);
		else bySectionAndNo.set(secKey, [entry]);

		const noList = byNoOnly.get(entry.originalNo);
		if (noList) noList.push(entry);
		else byNoOnly.set(entry.originalNo, [entry]);
	}
	return { bySectionAndNo, byNoOnly };
}

function lookupAnswerEntries(
	question: QdvlParsedQuestion,
	index: ReturnType<typeof indexAnswerEntries>,
	hasMultipleSectionsWithSameNo: boolean,
): IndependentAnswerEntry[] {
	if (!question.originalNo) return [];
	const secKey = `${normalizeSectionKey(question.section)}::${question.originalNo}`;
	const exact = index.bySectionAndNo.get(secKey);
	if (exact && exact.length > 0) return exact;

	// If answer sheet has no section headings (empty section), match by originalNo when unambiguous
	const emptySecKey = `::${question.originalNo}`;
	const fromUnsectioned = index.bySectionAndNo.get(emptySecKey);
	if (fromUnsectioned && fromUnsectioned.length > 0 && !hasMultipleSectionsWithSameNo) {
		return fromUnsectioned;
	}

	// Fallback: if this originalNo appears uniquely across the entire bank and answer sheet
	if (!hasMultipleSectionsWithSameNo) {
		const allByNo = index.byNoOnly.get(question.originalNo);
		if (allByNo && allByNo.length > 0) return allByNo;
	}

	return [];
}

function sameOptionIdSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const sa = [...a].sort();
	const sb = [...b].sort();
	return sa.every((v, i) => v === sb[i]);
}

export function buildQdvlImportPreview(input: {
	questionMarkdown: string;
	schoolAnswerMarkdown?: string;
	reviewAnswerMarkdown?: string;
	declaredCount?: number;
}): QdvlImportPreview {
	const questions = parseMarkdownQuestionBank(input.questionMarkdown, {
		declaredCount: input.declaredCount,
	});
	const schoolEntries = input.schoolAnswerMarkdown
		? parseIndependentAnswerSheet(input.schoolAnswerMarkdown, "school_key")
		: [];
	const reviewEntries = input.reviewAnswerMarkdown
		? parseIndependentAnswerSheet(input.reviewAnswerMarkdown, "personal_review")
		: [];

	const schoolIndex = indexAnswerEntries(schoolEntries);
	const reviewIndex = indexAnswerEntries(reviewEntries);

	const anomalies: QdvlImportAnomaly[] = [];

	// Track numbering per section for duplicate and gap detection
	const sectionNumbers = new Map<string, { sectionLabel: string; nums: number[]; seen: Map<number, number> }>();
	const globalNoSections = new Map<string, Set<string>>();

	for (const q of questions) {
		if (!q.originalNo) continue;
		const secKey = normalizeSectionKey(q.section);
		const set = globalNoSections.get(q.originalNo) ?? new Set<string>();
		set.add(secKey);
		globalNoSections.set(q.originalNo, set);
	}

	const duplicateKeys = new Set<string>();
	for (const q of questions) {
		if (!q.originalNo) continue;
		const num = Number.parseInt(q.originalNo, 10);
		if (!Number.isFinite(num)) continue;
		const secKey = normalizeSectionKey(q.section);
		let rec = sectionNumbers.get(secKey);
		if (!rec) {
			rec = { sectionLabel: q.section, nums: [], seen: new Map() };
			sectionNumbers.set(secKey, rec);
		}
		const prevCount = rec.seen.get(num) ?? 0;
		rec.seen.set(num, prevCount + 1);
		if (prevCount >= 1) {
			duplicateKeys.add(`${secKey}::${q.originalNo}`);
			anomalies.push({
				kind: "duplicate_number",
				originalNo: q.originalNo,
				section: q.section,
				lineStart: q.lineStart,
				message: `Duplicate question number ${q.originalNo}${q.section ? ` in section "${q.section}"` : ""}`,
			});
		} else {
			rec.nums.push(num);
		}
	}

	// Detect missing numbers (gaps) within each section
	for (const [, rec] of sectionNumbers) {
		if (rec.nums.length < 2) continue;
		const sorted = [...rec.nums].sort((a, b) => a - b);
		for (let i = 1; i < sorted.length; i++) {
			const prev = sorted[i - 1]!;
			const curr = sorted[i]!;
			if (curr - prev > 1) {
				for (let missing = prev + 1; missing < curr; missing++) {
					anomalies.push({
						kind: "missing_number",
						originalNo: String(missing),
						section: rec.sectionLabel,
						message: `Missing question number ${missing}${rec.sectionLabel ? ` in section "${rec.sectionLabel}"` : ""} (gap between ${prev} and ${curr})`,
					});
				}
			}
		}
	}

	// Attach independent answer claims and validate each question
	const attachExternalClaims = (
		q: QdvlParsedQuestion,
		entries: IndependentAnswerEntry[],
		kind: QdvlClaimKind,
	) => {
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx]!;
			// Promote unknown-type question to true_false if answer sheet clearly provides T/F key
			if (q.type === "unknown" && q.stem && q.options.length === 0 && isTrueFalseRawKey(entry.rawKey)) {
				q.type = "true_false";
				q.options = makeTrueFalseOptions();
				if (q.status === "unparsed") {
					q.status = "practice_only";
					q.statusReason = undefined;
				}
			}
			const resolved = resolveKeyToOptionIds(entry.rawKey, q.type, q.options);
			q.claims.push({
				id: `claim_${kind}_${computeStableFingerprint(`${q.fingerprint}|${kind}|${idx}|${entry.rawKey}`).slice(0, 8)}`,
				kind,
				rawKey: entry.rawKey,
				optionIds: resolved.optionIds,
				rationale: entry.rationale,
				section: entry.section || q.section,
				originalNo: entry.originalNo,
			});
		}
	};

	for (const q of questions) {
		const multiSec = (globalNoSections.get(q.originalNo)?.size ?? 0) > 1;
		const matchedSchool = lookupAnswerEntries(q, schoolIndex, multiSec);
		const matchedReview = lookupAnswerEntries(q, reviewIndex, multiSec);

		attachExternalClaims(q, matchedSchool, "school_key");
		attachExternalClaims(q, matchedReview, "personal_review");

		// Re-evaluate anomalies & final status for this question
		if (q.status === "unparsed") {
			anomalies.push({
				kind: "unparsed_block",
				originalNo: q.originalNo || undefined,
				section: q.section || undefined,
				lineStart: q.lineStart,
				message: q.statusReason ?? `Unparsed block at line ${q.lineStart}`,
			});
			continue;
		}

		const reasons: string[] = [];
		const secKey = `${normalizeSectionKey(q.section)}::${q.originalNo}`;
		if (duplicateKeys.has(secKey)) {
			reasons.push(`Duplicate question number ${q.originalNo}`);
		}

		if (q.type === "mcq" && q.options.length < 2) {
			anomalies.push({
				kind: "few_options",
				originalNo: q.originalNo,
				section: q.section,
				lineStart: q.lineStart,
				message: `Question ${q.originalNo} has only ${q.options.length} option(s)`,
			});
			reasons.push(`Fewer than 2 options (${q.options.length})`);
		}

		if (q.claims.length === 0) {
			anomalies.push({
				kind: "missing_key",
				originalNo: q.originalNo,
				section: q.section,
				lineStart: q.lineStart,
				message: `Question ${q.originalNo} has no answer key`,
			});
			if (reasons.length > 0) {
				q.status = "needs_review";
				q.statusReason = reasons.join("; ");
			} else {
				q.status = "practice_only";
				q.statusReason = "Missing answer key";
			}
			continue;
		}

		// Validate every claim on this question
		for (const claim of q.claims) {
			const resolved = resolveKeyToOptionIds(claim.rawKey, q.type, q.options);
			// Keep claim.optionIds synced with final question type/options
			claim.optionIds = resolved.optionIds;

			if (resolved.outOfRange) {
				anomalies.push({
					kind: "out_of_range_key",
					originalNo: q.originalNo,
					section: q.section,
					lineStart: q.lineStart,
					message: `Question ${q.originalNo} (${claim.kind}) key "${claim.rawKey}" is out of range`,
				});
				reasons.push(`Out-of-range key "${claim.rawKey}" (${claim.kind})`);
			}
			if (resolved.multipleAnswers) {
				anomalies.push({
					kind: "multiple_answers",
					originalNo: q.originalNo,
					section: q.section,
					lineStart: q.lineStart,
					message: `Question ${q.originalNo} (${claim.kind}) has multiple answers "${claim.rawKey}"`,
				});
				reasons.push(`Multiple answers "${claim.rawKey}" (${claim.kind})`);
			}
		}

		// Check conflicts across claims (e.g. school_key vs personal_review or inline_key)
		const nonEmptyClaims = q.claims.filter((c) => c.optionIds.length > 0);
		if (nonEmptyClaims.length >= 2) {
			const firstIds = nonEmptyClaims[0]!.optionIds;
			const hasConflict = nonEmptyClaims.some(
				(c) => !sameOptionIdSet(c.optionIds, firstIds),
			);
			if (hasConflict) {
				const summary = q.claims
					.map((c) => `${c.kind}:${c.rawKey}`)
					.join(" vs ");
				anomalies.push({
					kind: "conflict_key",
					originalNo: q.originalNo,
					section: q.section,
					lineStart: q.lineStart,
					message: `Question ${q.originalNo} has conflicting keys (${summary})`,
				});
				reasons.push(`Conflicting keys (${summary})`);
			}
		}

		if (reasons.length > 0) {
			q.status = "needs_review";
			q.statusReason = reasons.join("; ");
		} else {
			q.status = "gradable";
			q.statusReason = undefined;
		}
	}

	if (
		input.declaredCount !== undefined &&
		questions.length !== input.declaredCount
	) {
		anomalies.push({
			kind: "count_mismatch",
			message: `Declared ${input.declaredCount} questions, but parsed ${questions.length}`,
		});
	}

	const counts: QdvlImportCounts = {
		total: questions.length,
		gradable: 0,
		practiceOnly: 0,
		needsReview: 0,
		unparsed: 0,
	};
	for (const q of questions) {
		switch (q.status) {
			case "gradable":
				counts.gradable++;
				break;
			case "practice_only":
				counts.practiceOnly++;
				break;
			case "needs_review":
				counts.needsReview++;
				break;
			case "unparsed":
				counts.unparsed++;
				break;
		}
	}

	const importHash = computeStableFingerprint(
		JSON.stringify({
			q: input.questionMarkdown,
			s: input.schoolAnswerMarkdown ?? "",
			r: input.reviewAnswerMarkdown ?? "",
			d: input.declaredCount ?? null,
		}),
	);

	return {
		importHash,
		questions,
		counts,
		anomalies,
		...(input.declaredCount !== undefined
			? { declaredCount: input.declaredCount }
			: {}),
	};
}
