import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("QDVL zh-cn-ui data-lhzh-skip protection & entry wiring", () => {
	it("applies data-lhzh-skip on question stems and options in components/library/qdvl-study-view.tsx", async () => {
		const studyViewPath = path.join(REPO_ROOT, "components/library/qdvl-study-view.tsx");
		const src = await fsp.readFile(studyViewPath, "utf8");

		// Question list item stem
		assert.match(
			src,
			/<[a-z]+[^>]*data-lhzh-skip(?:=""|(?:\s|>))[^>]*>[\s\S]{0,120}\{q\.stem\}/,
			"Expected question list stem {q.stem} to be wrapped with data-lhzh-skip",
		);

		// Active question stem
		assert.match(
			src,
			/<[a-z]+[^>]*data-lhzh-skip(?:=""|(?:\s|>))[^>]*>[\s\S]{0,120}\{activeQuestion\.stem\}/,
			"Expected active question stem {activeQuestion.stem} to be wrapped with data-lhzh-skip",
		);

		// Option label and option text
		assert.match(
			src,
			/<[a-z]+[^>]*data-lhzh-skip(?:=""|(?:\s|>))[^>]*>[\s\S]{0,160}\{opt\.label\}/,
			"Expected option label {opt.label} to be wrapped with data-lhzh-skip",
		);
		assert.match(
			src,
			/<[a-z]+[^>]*data-lhzh-skip(?:=""|(?:\s|>))[^>]*>[\s\S]{0,160}\{opt\.text\}/,
			"Expected option text {opt.text} to be wrapped with data-lhzh-skip",
		);
	});

	it("zh-cn-ui translate.js respects data-lhzh-skip in walk(), skip(), and onMutations()", async () => {
		const translatePath = path.join(REPO_ROOT, "android/builtin-plugins/zh-cn-ui/dist/assets/translate.js");
		const translateSrc = await fsp.readFile(translatePath, "utf8");
		assert.match(translateSrc, /\[data-lhzh-skip\]/, "translate.js must include [data-lhzh-skip] in SKIP_SELECTOR");

		const dom = parseHTML(`<!doctype html>
<html>
	<head><title>Library</title></head>
	<body>
		<header>
			<button id="ui-library">Library</button>
			<button id="ui-exams">Exams</button>
		</header>
		<main>
			<div id="qdvl-stem" data-lhzh-skip="">Which of the following is NOT true about Library cristae?</div>
			<button id="qdvl-opt-btn" type="button">
				<span id="qdvl-opt-label" data-lhzh-skip="">A</span>
				<span id="qdvl-opt-text" data-lhzh-skip="">Library</span>
			</button>
			<div data-lhzh-skip="">
				<button id="qdvl-nested-btn" type="button">Mitochondrial inner membrane cristae</button>
			</div>
		</main>
	</body>
</html>`);

		class FakeMutationObserver {
			cb: (records: unknown[]) => void;
			constructor(cb: (records: unknown[]) => void) {
				this.cb = cb;
			}
			observe() {}
			disconnect() {}
		}

		const prevDocument = globalThis.document;
		const prevNodeFilter = globalThis.NodeFilter;
		const prevMutationObserver = globalThis.MutationObserver;
		const prevRaf = globalThis.requestAnimationFrame;

		// linkedom's built-in createTreeWalker ignores the NodeFilter argument;
		// wrap it with spec-compliant FILTER_ACCEPT / FILTER_REJECT subtree skipping
		// so Translator.walk()'s real acceptNode callback in translate.js is exercised.
		const origDoc = dom.document as unknown as Record<string, unknown>;
		origDoc.createTreeWalker = (
			root: { children?: ArrayLike<unknown> },
			_whatToShow: number,
			filter?: { acceptNode?: (n: unknown) => number } | ((n: unknown) => number),
		) => {
			const accept = typeof filter === "function" ? filter : filter?.acceptNode;
			const accepted: unknown[] = [];
			const visit = (parent: { children?: ArrayLike<unknown> }) => {
				const kids = parent.children ? Array.from(parent.children) : [];
				for (const child of kids) {
					const decision = accept ? accept(child) : 1;
					if (decision === 2) continue; // FILTER_REJECT: skip node and its subtree
					if (decision === 1) accepted.push(child); // FILTER_ACCEPT
					visit(child as { children?: ArrayLike<unknown> });
				}
			};
			visit(root);
			let idx = 0;
			return {
				nextNode: () => (idx < accepted.length ? accepted[idx++] : null),
			};
		};

		Object.assign(globalThis, {
			document: dom.document,
			NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
			MutationObserver: FakeMutationObserver,
			requestAnimationFrame: undefined,
		});

		try {
			const { Translator } = (await import(
				"../android/builtin-plugins/zh-cn-ui/dist/assets/translate.js"
			)) as {
				Translator: new () => {
					walk(root: unknown): void;
					skip(el: unknown): boolean;
					onMutations(records: unknown[]): void;
					setOnMiss(cb: ((key: string) => void) | null): void;
					pendingMutations: unknown[];
				};
			};

			const translator = new Translator();
			const missedKeys: string[] = [];
			translator.setOnMiss((k) => missedKeys.push(k));

			const uiLibrary = dom.document.getElementById("ui-library")!;
			const uiExams = dom.document.getElementById("ui-exams")!;
			const stemEl = dom.document.getElementById("qdvl-stem")!;
			const optLabelEl = dom.document.getElementById("qdvl-opt-label")!;
			const optTextEl = dom.document.getElementById("qdvl-opt-text")!;
			const nestedBtnEl = dom.document.getElementById("qdvl-nested-btn")!;

			assert.equal(translator.skip(uiLibrary), false);
			assert.equal(translator.skip(stemEl), true);
			assert.equal(translator.skip(optLabelEl), true);
			assert.equal(translator.skip(optTextEl), true);
			assert.equal(translator.skip(nestedBtnEl), true);

			translator.walk(dom.document.body);

			// Normal UI chrome is translated
			assert.equal(uiLibrary.textContent, "资料库");
			assert.equal(uiExams.textContent, "考试日程");

			// Protected QDVL stem, option text, and nested elements stay untouched
			assert.equal(stemEl.textContent, "Which of the following is NOT true about Library cristae?");
			assert.equal(optLabelEl.textContent, "A");
			assert.equal(optTextEl.textContent, "Library");
			assert.equal(nestedBtnEl.textContent, "Mitochondrial inner membrane cristae");

			// Protected text must never be queued to model translation via onMiss
			assert.deepEqual(missedKeys, []);

			// Dynamic mutations inside [data-lhzh-skip] are ignored and never mutate text
			stemEl.textContent = "Exams";
			translator.onMutations([{ type: "characterData", target: stemEl.firstChild }]);
			assert.equal(stemEl.textContent, "Exams");
			assert.equal(translator.pendingMutations.length, 0);
		} finally {
			Object.assign(globalThis, {
				document: prevDocument,
				NodeFilter: prevNodeFilter,
				MutationObserver: prevMutationObserver,
				requestAnimationFrame: prevRaf,
			});
		}
	});

	it("wires non-intrusive 按题看图学 entry points in LibraryView and ExamsView without altering 考前复习", async () => {
		const librarySrc = await fsp.readFile(path.join(REPO_ROOT, "components/library/library-view.tsx"), "utf8");
		assert.match(librarySrc, /\/library\/study\?courseId=\$\{encodeURIComponent\(/);
		assert.match(librarySrc, /按题看图学/);

		const examsSrc = await fsp.readFile(path.join(REPO_ROOT, "components/exams/exams-view.tsx"), "utf8");
		assert.match(examsSrc, /考前复习/);
		assert.match(examsSrc, /qs\.get\("review"\)/);
		assert.match(
			examsSrc,
			/\/library\/study\?courseId=\$\{encodeURIComponent\(exam\.courseId!?\)\}&examId=\$\{encodeURIComponent\(exam\.id\)\}/,
		);
		assert.match(examsSrc, /按题看图学/);
	});
});
