export type ReaderFontSize = "sm" | "base" | "lg" | "xl";
export type ReaderLineHeight = "compact" | "normal" | "relaxed";

export interface ReaderPrefs {
	fontSize: ReaderFontSize;
	lineHeight: ReaderLineHeight;
}

export const READER_PREFS_STORAGE_KEY = "lh:library:reader-prefs";

export const DEFAULT_READER_PREFS: ReaderPrefs = {
	fontSize: "base",
	lineHeight: "normal",
};

const VALID_FONT_SIZES = new Set<ReaderFontSize>(["sm", "base", "lg", "xl"]);
const VALID_LINE_HEIGHTS = new Set<ReaderLineHeight>(["compact", "normal", "relaxed"]);

const FONT_SIZE_CLASSES: Record<ReaderFontSize, string> = {
	sm: "prose-sm text-[13px]",
	base: "prose-sm text-sm",
	lg: "prose-base text-base",
	xl: "prose-lg text-lg",
};

const LINE_HEIGHT_CLASSES: Record<ReaderLineHeight, string> = {
	compact: "leading-snug",
	normal: "leading-relaxed",
	relaxed: "leading-loose",
};

export function parseReaderPrefs(raw: unknown): ReaderPrefs {
	if (raw == null) return { ...DEFAULT_READER_PREFS };
	let obj: unknown = raw;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return { ...DEFAULT_READER_PREFS };
		try {
			obj = JSON.parse(trimmed);
		} catch {
			return { ...DEFAULT_READER_PREFS };
		}
	}
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
		return { ...DEFAULT_READER_PREFS };
	}
	const record = obj as Record<string, unknown>;
	const fontSize =
		typeof record.fontSize === "string" && VALID_FONT_SIZES.has(record.fontSize as ReaderFontSize)
			? (record.fontSize as ReaderFontSize)
			: DEFAULT_READER_PREFS.fontSize;
	const lineHeight =
		typeof record.lineHeight === "string" && VALID_LINE_HEIGHTS.has(record.lineHeight as ReaderLineHeight)
			? (record.lineHeight as ReaderLineHeight)
			: DEFAULT_READER_PREFS.lineHeight;
	return { fontSize, lineHeight };
}

export function readerPrefsClasses(prefs: ReaderPrefs): string {
	const safe = parseReaderPrefs(prefs);
	return `${FONT_SIZE_CLASSES[safe.fontSize]} ${LINE_HEIGHT_CLASSES[safe.lineHeight]}`;
}

export function computeScrollPercent(
	scrollTop: number,
	scrollHeight: number,
	clientHeight: number,
): number {
	if (!Number.isFinite(scrollTop) || !Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) {
		return 0;
	}
	const maxScroll = scrollHeight - clientHeight;
	if (maxScroll <= 0) return 0;
	const raw = (scrollTop / maxScroll) * 100;
	return Math.min(100, Math.max(0, Math.round(raw)));
}
