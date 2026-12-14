import assert from "node:assert/strict";
import test from "node:test";
import {
	computeScrollPercent,
	DEFAULT_READER_PREFS,
	parseReaderPrefs,
	READER_PREFS_STORAGE_KEY,
	readerPrefsClasses,
} from "../src/core/library/reader-prefs.ts";

test("parseReaderPrefs returns defaults for null, empty, invalid JSON, or non-object inputs", () => {
	assert.deepEqual(parseReaderPrefs(null), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs(undefined), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs(""), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs("   "), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs("{bad-json"), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs("[]"), DEFAULT_READER_PREFS);
	assert.deepEqual(parseReaderPrefs(42), DEFAULT_READER_PREFS);
});

test("parseReaderPrefs parses valid JSON strings and objects and sanitizes invalid fields", () => {
	assert.deepEqual(
		parseReaderPrefs(JSON.stringify({ fontSize: "xl", lineHeight: "relaxed" })),
		{ fontSize: "xl", lineHeight: "relaxed" },
	);
	assert.deepEqual(
		parseReaderPrefs({ fontSize: "sm", lineHeight: "compact" }),
		{ fontSize: "sm", lineHeight: "compact" },
	);
	assert.deepEqual(
		parseReaderPrefs({ fontSize: "huge", lineHeight: "relaxed" }),
		{ fontSize: "base", lineHeight: "relaxed" },
	);
	assert.deepEqual(
		parseReaderPrefs({ fontSize: "lg", lineHeight: "invalid" }),
		{ fontSize: "lg", lineHeight: "normal" },
	);
	assert.equal(READER_PREFS_STORAGE_KEY, "lh:library:reader-prefs");
});

test("readerPrefsClasses maps every font size and line height to Tailwind classes", () => {
	const smCompact = readerPrefsClasses({ fontSize: "sm", lineHeight: "compact" });
	assert.match(smCompact, /prose-sm/);
	assert.match(smCompact, /leading-snug/);

	const baseNormal = readerPrefsClasses(DEFAULT_READER_PREFS);
	assert.match(baseNormal, /text-sm/);
	assert.match(baseNormal, /leading-relaxed/);

	const lgRelaxed = readerPrefsClasses({ fontSize: "lg", lineHeight: "relaxed" });
	assert.match(lgRelaxed, /prose-base/);
	assert.match(lgRelaxed, /text-base/);
	assert.match(lgRelaxed, /leading-loose/);

	const xlNormal = readerPrefsClasses({ fontSize: "xl", lineHeight: "normal" });
	assert.match(xlNormal, /prose-lg/);
	assert.match(xlNormal, /text-lg/);
	assert.match(xlNormal, /leading-relaxed/);
});

test("computeScrollPercent computes clamped 0-100 percentages and handles edge cases", () => {
	assert.equal(computeScrollPercent(0, 1000, 500), 0);
	assert.equal(computeScrollPercent(250, 1000, 500), 50);
	assert.equal(computeScrollPercent(500, 1000, 500), 100);
	assert.equal(computeScrollPercent(750, 1000, 500), 100);
	assert.equal(computeScrollPercent(-40, 1000, 500), 0);
	assert.equal(computeScrollPercent(0, 400, 500), 0);
	assert.equal(computeScrollPercent(0, 500, 500), 0);
	assert.equal(computeScrollPercent(Number.NaN, 1000, 500), 0);
	assert.equal(computeScrollPercent(100, Number.POSITIVE_INFINITY, 500), 0);
});
