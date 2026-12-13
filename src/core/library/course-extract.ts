export interface ExtractedCourseDraft {
	name: string;
	description?: string;
}

/**
 * Parse a JSON object (`{ courses: [...] }`) or JSON array (`[...]`) returned by a vision model
 * into deduplicated, bounded course drafts.
 */
export function parseExtractedCoursesJson(rawText: string): ExtractedCourseDraft[] {
	if (typeof rawText !== "string" || !rawText.trim()) return [];

	let cleaned = rawText.trim();
	const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i.exec(cleaned);
	if (fenceMatch) {
		cleaned = fenceMatch[1]!.trim();
	} else {
		const objStart = cleaned.indexOf("{");
		const arrStart = cleaned.indexOf("[");
		if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
			const arrEnd = cleaned.lastIndexOf("]");
			if (arrEnd > arrStart) cleaned = cleaned.slice(arrStart, arrEnd + 1);
		} else if (objStart >= 0) {
			const objEnd = cleaned.lastIndexOf("}");
			if (objEnd > objStart) cleaned = cleaned.slice(objStart, objEnd + 1);
		}
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		return [];
	}

	const rawList: unknown[] = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { courses?: unknown }).courses)
			? (parsed as { courses: unknown[] }).courses
			: [];

	const seen = new Set<string>();
	const out: ExtractedCourseDraft[] = [];

	for (const item of rawList) {
		let rawName = "";
		let rawDesc = "";
		if (typeof item === "string") {
			rawName = item;
		} else if (item && typeof item === "object") {
			const rec = item as { name?: unknown; title?: unknown; course?: unknown; description?: unknown; note?: unknown };
			if (typeof rec.name === "string") rawName = rec.name;
			else if (typeof rec.title === "string") rawName = rec.title;
			else if (typeof rec.course === "string") rawName = rec.course;
			if (typeof rec.description === "string") rawDesc = rec.description;
			else if (typeof rec.note === "string") rawDesc = rec.note;
		}

		const name = rawName.replace(/\s+/g, " ").trim().slice(0, 80);
		if (!name) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);

		const description = rawDesc.replace(/\s+/g, " ").trim().slice(0, 200);
		out.push(description ? { name, description } : { name });
		if (out.length >= 60) break;
	}

	return out;
}
