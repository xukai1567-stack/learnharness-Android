import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import {
	type GeneralEvidenceQuery,
	type QdvlRawEvidenceCandidate,
	rankGeneralEvidenceCandidates,
} from "../../core/qdvl/retrieval.ts";

export type TextbookSourceKind = "textbook" | "slides" | "page_crop";
export type WebSourceKind = "wikimedia" | "web_search";
export type VisualSourceKind = TextbookSourceKind | WebSourceKind;

export interface AuthorizedVisualScope {
	mode: "off" | "course" | "doc";
	courseId?: string;
	docId?: string;
	allowedDocIds?: string[];
}

export interface TextbookEvidenceItem {
	id: string;
	docId: string;
	docSha256: string;
	parseVersion: string;
	assetDigest: string;
	page: number | null;
	chapter: string;
	docTitle: string;
	sourceKind: TextbookSourceKind;
	matchBasis: "local_caption_match";
	imageUrl: string;
	caption: string;
	heading: string;
	score: number;
	confidence: "high" | "medium" | "low";
	reasons: string[];
	figureId?: string;
	figureRelPath?: string;
}

export interface WebReferenceImageItem {
	id: string;
	title: string;
	imageUrl: string;
	cachedUrl?: string;
	cacheId?: string;
	sourceUrl?: string;
	sourceKind: WebSourceKind;
	attribution?: string;
	mimeType?: string;
}

export interface VisualDocRecord {
	id: string;
	title: string;
	sha256: string;
	courseId?: string;
	docKind?: string;
	parseVersion?: string;
}

export interface VisualFigureRecord {
	id?: string;
	docId: string;
	docSha256: string;
	parseVersion?: string;
	assetDigest?: string;
	relPath: string;
	pageNo: number | null;
	caption: string;
	nearbyText?: string;
	heading?: string;
	chapter?: string;
	figureKind?: string;
	sourceKind?: TextbookSourceKind;
	imageUrl: string;
}

export interface RetrieveVisualEvidenceInput extends GeneralEvidenceQuery {
	scope?: AuthorizedVisualScope;
	maxResults?: number;
}

export interface VisualEvidenceDeps {
	listDocs?: () => Promise<VisualDocRecord[]>;
	listFigures?: (docId: string) => Promise<VisualFigureRecord[]>;
}

function inferTextbookSourceKind(
	docKind?: string,
	explicit?: TextbookSourceKind,
): TextbookSourceKind {
	if (explicit) return explicit;
	const k = (docKind ?? "").toLowerCase();
	if (k.includes("slide") || k.includes("ppt")) return "slides";
	if (k.includes("crop")) return "page_crop";
	return "textbook";
}

function computeAssetDigest(fig: VisualFigureRecord): string {
	if (fig.assetDigest && fig.assetDigest.trim()) return fig.assetDigest.trim();
	return createHash("sha256")
		.update(`${fig.docSha256}:${fig.relPath}:${fig.pageNo ?? ""}`)
		.digest("hex")
		.slice(0, 16);
}

/**
 * Check whether a document is authorized under the current request/session scope.
 * Never searches the full library when scope is omitted or mode === "off".
 */
export function isDocAuthorizedInScope(
	doc: VisualDocRecord,
	scope?: AuthorizedVisualScope,
): boolean {
	if (!scope || scope.mode === "off") return false;
	if (scope.allowedDocIds && scope.allowedDocIds.length > 0) {
		if (!scope.allowedDocIds.includes(doc.id)) return false;
	}
	if (scope.mode === "doc") {
		if (!scope.docId) return false;
		return doc.id === scope.docId;
	}
	if (scope.mode === "course") {
		if (!scope.courseId) return false;
		return doc.courseId === scope.courseId;
	}
	return false;
}

/**
 * Retrieve MinerU-parsed textbook figures strictly within the authorized scope.
 */
export async function retrieveVisualEvidence(
	input: RetrieveVisualEvidenceInput,
	deps?: VisualEvidenceDeps,
): Promise<TextbookEvidenceItem[]> {
	if (!input.scope || input.scope.mode === "off") {
		return [];
	}
	if (!deps?.listDocs || !deps?.listFigures) {
		return [];
	}

	const allDocs = await deps.listDocs();
	const authorizedDocs = allDocs.filter((doc) =>
		isDocAuthorizedInScope(doc, input.scope),
	);
	if (authorizedDocs.length === 0) {
		return [];
	}

	const rawCandidates: QdvlRawEvidenceCandidate[] = [];
	const metaById = new Map<
		string,
		{
			parseVersion: string;
			assetDigest: string;
			chapter: string;
			sourceKind: TextbookSourceKind;
		}
	>();

	for (const doc of authorizedDocs) {
		const figures = await deps.listFigures(doc.id);
		const docParseVersion = doc.parseVersion ?? "mineru-v1";
		for (const fig of figures) {
			const candId = fig.id ?? `${doc.id}:${fig.relPath}`;
			const parseVersion = fig.parseVersion ?? docParseVersion;
			const assetDigest = computeAssetDigest(fig);
			const chapter = fig.chapter ?? fig.heading ?? "";
			const sourceKind = inferTextbookSourceKind(doc.docKind, fig.sourceKind);

			metaById.set(candId, {
				parseVersion,
				assetDigest,
				chapter,
				sourceKind,
			});

			rawCandidates.push({
				id: candId,
				docId: doc.id,
				docTitle: doc.title,
				docSha256: fig.docSha256 || doc.sha256,
				locatorKind: "figure",
				figureId: fig.id,
				figureRelPath: fig.relPath,
				pageNo: fig.pageNo,
				caption: fig.caption,
				nearbyText: fig.nearbyText ?? "",
				heading: fig.heading ?? chapter,
				figureKind: fig.figureKind,
				sourceLabel: sourceKind === "slides" ? "课件" : "教材原图",
				imageUrl: fig.imageUrl,
			});
		}
	}

	if (rawCandidates.length === 0) {
		return [];
	}

	const maxResults = Math.min(Math.max(1, input.maxResults ?? 2), 4);
	const ranked = rankGeneralEvidenceCandidates(
		{
			query: input.query,
			selectedText: input.selectedText,
			currentPage: input.currentPage,
			chapter: input.chapter,
			terms: input.terms,
			customAliases: input.customAliases,
			maxResults,
		},
		rawCandidates,
	);

	// Filter out low-score unrelated candidates so non-visual / cross-book queries don't get false positives
	const relevant = ranked.filter((item) => item.score >= 0.25);

	return relevant.map((item) => {
		const meta = metaById.get(item.id);
		return {
			id: item.id,
			docId: item.docId,
			docSha256: item.docSha256,
			parseVersion: meta?.parseVersion ?? "mineru-v1",
			assetDigest: meta?.assetDigest ?? "",
			page: item.pageNo,
			chapter: meta?.chapter ?? item.heading ?? "",
			docTitle: item.docTitle,
			sourceKind: meta?.sourceKind ?? "textbook",
			matchBasis: "local_caption_match",
			imageUrl: item.imageUrl,
			caption: item.caption,
			heading: item.heading,
			score: item.score,
			confidence: item.confidence,
			reasons: item.reasons,
			...(item.figureId ? { figureId: item.figureId } : {}),
			...(item.figureRelPath ? { figureRelPath: item.figureRelPath } : {}),
		};
	});
}

export interface WebImageSearchOptions {
	query: string;
	limit?: number;
	fetchFn?: typeof fetch;
	tavilyApiKey?: string;
	braveApiKey?: string;
	cacheDir?: string;
}

function defaultWebCacheDir(): string {
	return join(process.env.LH_DATA_DIR || join(process.cwd(), "data"), "visual-web-cache");
}

function guessExtFromMimeOrUrl(mime?: string, url?: string): string {
	const m = (mime ?? "").toLowerCase();
	if (m.includes("png")) return ".png";
	if (m.includes("webp")) return ".webp";
	if (m.includes("svg")) return ".svg";
	if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
	if (url) {
		try {
			const ext = extname(new URL(url).pathname).toLowerCase();
			if ([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"].includes(ext)) {
				return ext;
			}
		} catch {
			// ignore invalid URL
		}
	}
	return ".jpg";
}

export async function cacheWebImage(
	imageUrl: string,
	options?: {
		fetchFn?: typeof fetch;
		cacheDir?: string;
		sourceKind?: WebSourceKind;
		title?: string;
	},
): Promise<{
	cacheId: string;
	cachedUrl: string;
	filePath: string;
	mimeType: string;
} | null> {
	const fetchFn = options?.fetchFn ?? fetch;
	const cacheDir = options?.cacheDir ?? defaultWebCacheDir();
	try {
		const resp = await fetchFn(imageUrl);
		if (!resp.ok) return null;
		const contentType = resp.headers.get("content-type") ?? "image/jpeg";
		const buf = Buffer.from(await resp.arrayBuffer());
		if (buf.length === 0) return null;

		const hash = createHash("sha256").update(imageUrl).digest("hex").slice(0, 24);
		const ext = guessExtFromMimeOrUrl(contentType, imageUrl);
		const cacheId = `${hash}${ext}`;
		await mkdir(cacheDir, { recursive: true });
		const filePath = join(cacheDir, cacheId);
		const metaPath = join(cacheDir, `${hash}.meta.json`);

		await writeFile(filePath, buf);
		await writeFile(
			metaPath,
			JSON.stringify({
				imageUrl,
				mimeType: contentType,
				sourceKind: options?.sourceKind ?? "wikimedia",
				title: options?.title ?? "",
				cachedAt: new Date().toISOString(),
			}),
			"utf8",
		);

		return {
			cacheId,
			cachedUrl: `/api/visual/web-image?id=${encodeURIComponent(cacheId)}`,
			filePath,
			mimeType: contentType,
		};
	} catch {
		return null;
	}
}

export async function readCachedWebImage(
	cacheId: string,
	cacheDir = defaultWebCacheDir(),
): Promise<{ buffer: Buffer; mimeType: string } | null> {
	const safeId = cacheId.replace(/[^a-zA-Z0-9._-]/g, "");
	if (!safeId || safeId.includes("..")) return null;
	try {
		const filePath = join(cacheDir, safeId);
		const buffer = await readFile(filePath);
		const ext = extname(safeId).toLowerCase();
		const mimeType =
			ext === ".png"
				? "image/png"
				: ext === ".webp"
					? "image/webp"
					: ext === ".svg"
						? "image/svg+xml"
						: ext === ".gif"
							? "image/gif"
							: "image/jpeg";
		return { buffer, mimeType };
	} catch {
		return null;
	}
}

async function searchWikimediaCommons(
	query: string,
	limit: number,
	fetchFn: typeof fetch,
): Promise<WebReferenceImageItem[]> {
	const url = new URL("https://commons.wikimedia.org/w/api.php");
	url.searchParams.set("action", "query");
	url.searchParams.set("generator", "search");
	url.searchParams.set("gsrnamespace", "6");
	url.searchParams.set("gsrsearch", query);
	url.searchParams.set("gsrlimit", String(limit));
	url.searchParams.set("prop", "imageinfo");
	url.searchParams.set("iiprop", "url|mime|extmetadata");
	url.searchParams.set("format", "json");
	url.searchParams.set("origin", "*");

	const resp = await fetchFn(url.toString());
	if (!resp.ok) return [];
	const data = (await resp.json()) as {
		query?: {
			pages?: Record<
				string,
				{
					pageid?: number;
					title?: string;
					imageinfo?: Array<{
						url?: string;
						descriptionurl?: string;
						mime?: string;
					}>;
				}
			>;
		};
	};

	const pages = Object.values(data?.query?.pages ?? {});
	const results: WebReferenceImageItem[] = [];
	for (const p of pages) {
		const info = p.imageinfo?.[0];
		if (!info?.url) continue;
		results.push({
			id: `wikimedia:${p.pageid ?? results.length}`,
			title: (p.title ?? "Wikimedia Commons").replace(/^File:/, ""),
			imageUrl: info.url,
			sourceUrl: info.descriptionurl ?? info.url,
			sourceKind: "wikimedia",
			attribution: "Wikimedia Commons",
			mimeType: info.mime,
		});
		if (results.length >= limit) break;
	}
	return results;
}

async function searchTavilyImages(
	query: string,
	apiKey: string,
	limit: number,
	fetchFn: typeof fetch,
): Promise<WebReferenceImageItem[]> {
	const resp = await fetchFn("https://api.tavily.com/search", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			api_key: apiKey,
			query,
			max_results: limit,
			include_images: true,
		}),
	});
	if (!resp.ok) return [];
	const data = (await resp.json()) as {
		images?: Array<string | { url?: string; description?: string }>;
	};
	const images = data?.images ?? [];
	const results: WebReferenceImageItem[] = [];
	for (let i = 0; i < images.length && results.length < limit; i++) {
		const item = images[i];
		const url = typeof item === "string" ? item : item?.url;
		if (!url) continue;
		results.push({
			id: `tavily:${i}`,
			title:
				(typeof item === "object" && item?.description) || `${query} (${i + 1})`,
			imageUrl: url,
			sourceKind: "web_search",
			attribution: "Tavily Web Search",
		});
	}
	return results;
}

async function searchBraveImages(
	query: string,
	apiKey: string,
	limit: number,
	fetchFn: typeof fetch,
): Promise<WebReferenceImageItem[]> {
	const url = new URL("https://api.search.brave.com/res/v1/images/search");
	url.searchParams.set("q", query);
	url.searchParams.set("count", String(limit));
	const resp = await fetchFn(url.toString(), {
		headers: {
			Accept: "application/json",
			"X-Subscription-Token": apiKey,
		},
	});
	if (!resp.ok) return [];
	const data = (await resp.json()) as {
		results?: Array<{
			title?: string;
			url?: string;
			properties?: { url?: string };
			thumbnail?: { src?: string };
		}>;
	};
	const results: WebReferenceImageItem[] = [];
	for (let i = 0; i < (data?.results?.length ?? 0) && results.length < limit; i++) {
		const r = data.results?.[i];
		if (!r) continue;
		const imgUrl = r.properties?.url ?? r.thumbnail?.src;
		if (!imgUrl) continue;
		results.push({
			id: `brave:${i}`,
			title: r.title ?? `${query} (${i + 1})`,
			imageUrl: imgUrl,
			sourceUrl: r.url,
			sourceKind: "web_search",
			attribution: "Brave Image Search",
		});
	}
	return results;
}

/**
 * Search web reference images:
 * 1. Keyless Wikimedia Commons API first
 * 2. Fallback to configured Tavily (include_images) or Brave Images API
 * 3. Cache selected images to local disk and tag explicitly as wikimedia | web_search
 */
export async function searchWebReferenceImages(
	options: WebImageSearchOptions,
): Promise<WebReferenceImageItem[]> {
	const fetchFn = options.fetchFn ?? fetch;
	const limit = Math.min(Math.max(1, options.limit ?? 2), 4);
	const cacheDir = options.cacheDir ?? defaultWebCacheDir();

	let items: WebReferenceImageItem[] = [];
	try {
		items = await searchWikimediaCommons(options.query, limit, fetchFn);
	} catch {
		items = [];
	}

	if (items.length === 0 && options.tavilyApiKey) {
		try {
			items = await searchTavilyImages(
				options.query,
				options.tavilyApiKey,
				limit,
				fetchFn,
			);
		} catch {
			items = [];
		}
	}

	if (items.length === 0 && options.braveApiKey) {
		try {
			items = await searchBraveImages(
				options.query,
				options.braveApiKey,
				limit,
				fetchFn,
			);
		} catch {
			items = [];
		}
	}

	const cachedItems: WebReferenceImageItem[] = [];
	for (const item of items.slice(0, limit)) {
		const cached = await cacheWebImage(item.imageUrl, {
			fetchFn,
			cacheDir,
			sourceKind: item.sourceKind,
			title: item.title,
		});
		cachedItems.push({
			...item,
			...(cached
				? { cachedUrl: cached.cachedUrl, cacheId: cached.cacheId }
				: {}),
		});
	}
	return cachedItems;
}
