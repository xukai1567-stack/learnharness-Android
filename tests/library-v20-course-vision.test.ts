import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseExtractedCoursesJson, type ModelCatalogResponse } from "../src/core";
import { selectVisionModel } from "../src/server/library/course-vision";
import { POST as postCourses } from "../app/api/library/courses/route";

describe("Course batch import via image recognition", () => {
	it("parses fenced JSON, bare arrays, deduplicates, and clamps lengths", () => {
		const fenced = "```json\n{\"courses\":[{\"name\":\"高等数学\",\"description\":\"张老师 · 4学分\"},{\"name\":\"高等数学\",\"description\":\"重复\"},\"线性代数\"]}\n```";
		assert.deepEqual(parseExtractedCoursesJson(fenced), [
			{ name: "高等数学", description: "张老师 · 4学分" },
			{ name: "线性代数" },
		]);

		const bare = JSON.stringify(["数据结构", "  数据结构  ", "操作系统"]);
		assert.deepEqual(parseExtractedCoursesJson(bare), [
			{ name: "数据结构" },
			{ name: "操作系统" },
		]);

		assert.deepEqual(parseExtractedCoursesJson("not json"), []);
	});

	it("selects configured vision models with slots.vision > defaults > strong > cheap priority", () => {
		const catalog = {
			providers: [
				{ id: "unconfigured", envVar: "U", keyPresent: false },
				{ id: "google", envVar: "G", keyPresent: true },
			],
			models: [
				{ id: "unconf-vision", name: "Unconf", provider: "unconfigured", reasoning: false, input: ["text", "image"], supportedLevels: [], cost: null, contextWindow: null, maxTokens: null },
				{ id: "text-only", name: "Text", provider: "google", reasoning: false, input: ["text"], supportedLevels: [], cost: null, contextWindow: null, maxTokens: null },
				{ id: "gemini-flash", name: "Gemini Flash", provider: "google", reasoning: false, input: ["text", "image"], supportedLevels: [], cost: null, contextWindow: null, maxTokens: null },
				{ id: "gemini-pro", name: "Gemini Pro", provider: "google", reasoning: true, input: ["text", "image"], supportedLevels: [], cost: null, contextWindow: null, maxTokens: null },
			],
			defaults: { model: { provider: "google", id: "gemini-pro" } },
			slots: {
				vision: { model: { provider: "google", id: "gemini-flash" } },
				strong: { model: { provider: "google", id: "gemini-pro" } },
				cheap: { model: { provider: "google", id: "gemini-flash" } },
			},
			rolePins: {} as ModelCatalogResponse["rolePins"],
		} as unknown as ModelCatalogResponse;

		const res = selectVisionModel(catalog);
		assert.equal(res.visionModels.length, 2);
		assert.equal(res.selected?.id, "gemini-flash");

		const requested = selectVisionModel(catalog, { provider: "google", id: "gemini-pro" });
		assert.equal(requested.selected?.id, "gemini-pro");
	});

	it("batch-creates courses and skips case-insensitive duplicates via POST /api/library/courses", async () => {
		const suffix = Date.now().toString(36);
		const name1 = `Linear Algebra ${suffix}`;
		const name2 = `高等数学 ${suffix}`;
		const name3 = `大学物理 ${suffix}`;
		const r1 = await postCourses(
			new Request("http://localhost/api/library/courses", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: name1 }),
			}),
		);
		assert.equal(r1.status, 201);

		const r2 = await postCourses(
			new Request("http://localhost/api/library/courses", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					courses: [
						{ name: name1.toLowerCase(), description: "duplicate" },
						{ name: name2, description: "必修" },
						{ name: name3 },
					],
				}),
			}),
		);
		assert.equal(r2.status, 201);
		const j2 = (await r2.json()) as { created: Array<{ name: string }>; skipped: Array<{ name: string }> };
		assert.deepEqual(j2.created.map((c) => c.name), [name2, name3]);
		assert.deepEqual(j2.skipped.map((s) => s.name), [name1.toLowerCase()]);
	});
});
