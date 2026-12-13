import { normalizeContext, type AssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { detectSupportedImageMimeType, processImage } from "../../agent/image-processing/index.ts";
import { piEngineForSpec } from "../../agent/models.ts";
import {
	parseExtractedCoursesJson,
	parseExtractedExamsJson,
	type ExtractedCourseDraft,
	type ExtractedExamDraft,
	type ModelCatalogResponse,
} from "../../core/index.ts";
import { modelCatalog } from "../model-catalog.ts";

export { detectSupportedImageMimeType };

export interface VisionModelOption {
	provider: string;
	id: string;
	name: string;
}

export function selectVisionModel(
	catalog: ModelCatalogResponse,
	requested?: { provider: string; id: string } | null,
): { selected: VisionModelOption | null; visionModels: VisionModelOption[] } {
	const providers = Array.isArray(catalog.providers) ? catalog.providers : [];
	const configured = providers.length > 0
		? new Set(providers.filter((p) => p && p.keyPresent).map((p) => p.id))
		: null;

	const visionModels: VisionModelOption[] = (catalog.models ?? [])
		.filter((m) =>
			m
			&& typeof m.provider === "string"
			&& typeof m.id === "string"
			&& Array.isArray(m.input)
			&& m.input.includes("image")
			&& (!configured || configured.has(m.provider)),
		)
		.map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.name?.trim() ? m.name.trim() : `${m.provider}/${m.id}`,
		}));

	const findInVision = (spec?: { provider: string; id: string } | null): VisionModelOption | null => {
		if (!spec?.provider || !spec?.id) return null;
		return visionModels.find((m) => m.provider === spec.provider && m.id === spec.id) ?? null;
	};

	const selected = findInVision(requested)
		?? findInVision(catalog.slots?.vision?.model)
		?? findInVision(catalog.defaults?.model)
		?? findInVision(catalog.slots?.strong?.model)
		?? findInVision(catalog.slots?.cheap?.model)
		?? visionModels[0]
		?? null;

	return { selected, visionModels };
}

export async function extractCoursesFromImages(
	images: Array<{ bytes: Buffer; mimeType: string }>,
	opts?: { model?: { provider: string; id: string } | null; signal?: AbortSignal },
): Promise<{ courses: ExtractedCourseDraft[]; model: VisionModelOption; visionModels: VisionModelOption[] }> {
	if (images.length === 0) {
		throw new Error("请至少选择一张课程表或课程列表图片。");
	}

	const catalog = await modelCatalog();
	const { selected, visionModels } = selectVisionModel(catalog, opts?.model);
	if (!selected) {
		throw new Error("未找到支持识图的已配置模型，请先在设置中配置支持视觉输入的模型（如 Gemini、GPT-4o、Claude 等）。");
	}

	const engine = piEngineForSpec({ provider: selected.provider, id: selected.id }, false);
	const resizeOptions = { ...engine.model.inputLimits?.images?.resize };
	const preparedImages: ImageContent[] = [];

	for (const img of images) {
		const res = await processImage(img.bytes, img.mimeType, { resizeOptions });
		if (!res.ok) {
			throw new Error("图片预处理失败，请尝试更换清晰图片或缩小图片尺寸。");
		}
		preparedImages.push({ type: "image", data: res.data, mimeType: res.mimeType });
	}

	const systemPrompt = [
		"You extract unique course names from timetable, syllabus, or course-list screenshots.",
		"Deduplicate repeated weekly slots of the same course so each distinct course appears only once.",
		"Return ONLY valid JSON matching: {\"courses\":[{\"name\":\"Course Name\",\"description\":\"Optional concise teacher/credits/schedule\"}]}.",
		"No markdown code fences or extra commentary.",
	].join("\n");

	const context = normalizeContext({
		systemPrompt,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "请从这些图片中提取所有不重复的课程名称（以及可选的简短备注，如任课教师、学分或上课时间），严格按 JSON 返回。",
					},
					...preparedImages,
				],
				timestamp: Date.now(),
			},
		],
	});

	const stream = engine.streamFn(engine.model, context, {
		temperature: 0.1,
		maxTokens: 2048,
		signal: opts?.signal,
	});

	let finalMessage: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "done") finalMessage = event.message;
		else if (event.type === "error") finalMessage = event.error;
	}

	if (!finalMessage || finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
		throw new Error(finalMessage?.errorMessage || "识图模型请求失败，请稍后重试。");
	}

	const text = finalMessage.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");

	return {
		courses: parseExtractedCoursesJson(text),
		model: selected,
		visionModels,
	};
}

export async function extractExamsFromImages(
	images: Array<{ bytes: Buffer; mimeType: string }>,
	courses: ReadonlyArray<{ id: string; name: string }> = [],
	opts?: { model?: { provider: string; id: string } | null; signal?: AbortSignal },
): Promise<{ exams: ExtractedExamDraft[]; model: VisionModelOption; visionModels: VisionModelOption[] }> {
	if (images.length === 0) {
		throw new Error("请至少选择一张考试安排表截图。");
	}

	const catalog = await modelCatalog();
	const { selected, visionModels } = selectVisionModel(catalog, opts?.model);
	if (!selected) {
		throw new Error("未找到支持识图的已配置模型，请先在设置中配置支持视觉输入的模型（如 Gemini、GPT-4o、Claude 等）。");
	}

	const engine = piEngineForSpec({ provider: selected.provider, id: selected.id }, false);
	const resizeOptions = { ...engine.model.inputLimits?.images?.resize };
	const preparedImages: ImageContent[] = [];

	for (const img of images) {
		const res = await processImage(img.bytes, img.mimeType, { resizeOptions });
		if (!res.ok) {
			throw new Error("图片预处理失败，请尝试更换清晰图片或缩小图片尺寸。");
		}
		preparedImages.push({ type: "image", data: res.data, mimeType: res.mimeType });
	}

	const currentYear = new Date().getFullYear();
	const courseNames = courses.map((c) => c.name).slice(0, 40);
	const systemPrompt = [
		"You extract exam schedule entries from exam timetable or notice screenshots.",
		`If a date omits the year, assume ${currentYear}. Normalize dates to YYYY-MM-DD and exam time ranges to 24-hour "HH:MM-HH:MM" (e.g. "09:00-11:00", or "HH:MM" if only start time is given).`,
		courseNames.length > 0 ? `Existing user courses (match if applicable): ${JSON.stringify(courseNames)}` : "",
		"Return ONLY valid JSON matching: {\"exams\":[{\"title\":\"Exam Title\",\"date\":\"YYYY-MM-DD\",\"time\":\"HH:MM-HH:MM\",\"location\":\"Room\",\"course\":\"Course Name\",\"notes\":\"Optional notes\"}]}.",
		"No markdown code fences or extra commentary.",
	].filter(Boolean).join("\n");

	const context = normalizeContext({
		systemPrompt,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "请从这些图片中提取所有考试安排（名称、日期、时间、考场、关联课程与备注），严格按 JSON 返回。",
					},
					...preparedImages,
				],
				timestamp: Date.now(),
			},
		],
	});

	const stream = engine.streamFn(engine.model, context, {
		temperature: 0.1,
		maxTokens: 2048,
		signal: opts?.signal,
	});

	let finalMessage: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "done") finalMessage = event.message;
		else if (event.type === "error") finalMessage = event.error;
	}

	if (!finalMessage || finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
		throw new Error(finalMessage?.errorMessage || "识图模型请求失败，请稍后重试。");
	}

	const text = finalMessage.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");

	return {
		exams: parseExtractedExamsJson(text, courses),
		model: selected,
		visionModels,
	};
}
