import { NextResponse } from "next/server";
import {
	detectSupportedImageMimeType,
	extractExamsFromImages,
	getLibraryManager,
	modelCatalog,
	selectVisionModel,
} from "@/src/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function detectImageMime(bytes: Buffer): string | null {
	const detected = detectSupportedImageMimeType(bytes);
	if (detected) return detected;
	if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
		return "image/png";
	}
	return null;
}

export async function GET() {
	try {
		const catalog = await modelCatalog();
		const { selected, visionModels } = selectVisionModel(catalog);
		return NextResponse.json(
			{ visionModels, defaultModel: selected },
			{ headers: NO_STORE },
		);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to load vision models" },
			{ status: 500, headers: NO_STORE },
		);
	}
}

export async function POST(request: Request) {
	try {
		const form = await request.formData();
		const rawFiles = [
			...form.getAll("images"),
			...form.getAll("file"),
		].filter((v): v is File => v instanceof File && v.size > 0);

		if (rawFiles.length === 0) {
			return NextResponse.json(
				{ error: "请至少上传一张考试安排表图片。" },
				{ status: 400, headers: NO_STORE },
			);
		}
		if (rawFiles.length > MAX_IMAGES) {
			return NextResponse.json(
				{ error: `单次最多上传 ${MAX_IMAGES} 张图片。` },
				{ status: 400, headers: NO_STORE },
			);
		}

		const images: Array<{ bytes: Buffer; mimeType: string }> = [];
		for (const file of rawFiles) {
			if (file.size > MAX_IMAGE_BYTES) {
				return NextResponse.json(
					{ error: `图片「${file.name}」超过 10 MiB 限制。` },
					{ status: 400, headers: NO_STORE },
				);
			}
			const bytes = Buffer.from(await file.arrayBuffer());
			const mimeType = detectImageMime(bytes);
			if (!mimeType) {
				return NextResponse.json(
					{ error: `图片「${file.name}」格式不支持，请使用 PNG、JPEG 或 WebP 图片。` },
					{ status: 400, headers: NO_STORE },
				);
			}
			images.push({ bytes, mimeType });
		}

		const provider = typeof form.get("provider") === "string" ? String(form.get("provider")).trim() : "";
		const modelId = typeof form.get("modelId") === "string" ? String(form.get("modelId")).trim() : "";
		const model = provider && modelId ? { provider, id: modelId } : null;
		const courses = getLibraryManager().store.listCourses();

		const result = await extractExamsFromImages(images, courses, {
			model,
			signal: request.signal,
		});
		return NextResponse.json(result, { headers: NO_STORE });
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "识图提取考试失败" },
			{ status: 400, headers: NO_STORE },
		);
	}
}
