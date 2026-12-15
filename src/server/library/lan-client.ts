export interface LanClientOptions {
	fetchFn?: typeof fetch;
	baseUrl?: string;
	token?: string;
}

export interface LanBridgePeerTarget {
	peerKeyId?: string;
	host: string;
	port: number;
	expectedCertSha256?: string;
}

export interface LanBridgeExchangeRequest extends LanBridgePeerTarget {
	payload: unknown;
}

export interface LanBridgeManifestRequest extends LanBridgePeerTarget {
	docId: string;
}

export interface LanBridgeDownloadFileRequest extends LanBridgePeerTarget {
	docId: string;
	relPath: string;
	targetPath: string;
	offset?: number;
	length?: number;
	expectedSha256?: string;
}

export interface LanBridgeDownloadFileResponse {
	ok: boolean;
	bytesWritten: number;
	sha256?: string;
	totalBytes?: number;
	error?: string;
}

export class LanBridgeError extends Error {
	readonly status: number;
	readonly code?: string;

	constructor(message: string, status = 502, code?: string) {
		super(message);
		this.name = "LanBridgeError";
		this.status = status;
		this.code = code;
	}
}

export function resolveLanBridgeBaseUrl(override?: string): string {
	if (override?.trim()) return override.trim().replace(/\/+$/, "");
	const port = process.env.LH_LAN_BRIDGE_PORT?.trim();
	if (!port) {
		throw new LanBridgeError("LH_LAN_BRIDGE_PORT is not configured", 503, "BRIDGE_UNAVAILABLE");
	}
	return `http://127.0.0.1:${port}`;
}

export function resolveLanInternalToken(override?: string): string {
	return (override ?? process.env.LH_LAN_INTERNAL_TOKEN ?? "").trim();
}

export class LanBridgeClient {
	private readonly fetchFn: typeof fetch;
	private readonly baseUrl?: string;
	private readonly token?: string;

	constructor(options: LanClientOptions = {}) {
		this.fetchFn = options.fetchFn ?? fetch;
		this.baseUrl = options.baseUrl;
		this.token = options.token;
	}

	private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
		const baseUrl = resolveLanBridgeBaseUrl(this.baseUrl);
		const token = resolveLanInternalToken(this.token);
		const headers = new Headers(init.headers);
		headers.set("content-type", "application/json");
		if (token) {
			headers.set("authorization", `Bearer ${token}`);
			headers.set("x-lh-internal-token", token);
		}
		const res = await this.fetchFn(`${baseUrl}${path}`, {
			...init,
			headers,
		});
		const text = await res.text();
		let parsed: Record<string, unknown> = {};
		if (text) {
			try {
				parsed = JSON.parse(text) as Record<string, unknown>;
			} catch {
				if (!res.ok) {
					throw new LanBridgeError(text || `Bridge HTTP ${res.status}`, res.status);
				}
			}
		}
		if (!res.ok) {
			const msg = typeof parsed.error === "string" ? parsed.error : `Bridge HTTP ${res.status}`;
			const code = typeof parsed.code === "string" ? parsed.code : undefined;
			throw new LanBridgeError(msg, res.status, code);
		}
		return parsed as T;
	}

	async getSelf<T = Record<string, unknown>>(): Promise<T> {
		return this.requestJson<T>("/bridge/self", { method: "GET" });
	}

	async getStatus<T = Record<string, unknown>>(): Promise<T> {
		return this.getSelf<T>();
	}

	async pingPeer<T = Record<string, unknown>>(req: {
		peerKeyId: string;
		host?: string;
		port?: number;
	}): Promise<T> {
		return this.requestJson<T>("/bridge/ping", {
			method: "POST",
			body: JSON.stringify(req),
		});
	}

	async exchangeWithPeer<T = Record<string, unknown>>(req: LanBridgeExchangeRequest): Promise<T> {
		return this.requestJson<T>("/bridge/exchange", {
			method: "POST",
			body: JSON.stringify({
				host: req.host,
				port: req.port,
				peerKeyId: req.peerKeyId,
				method: "POST",
				path: "/api/lan/internal/exchange",
				body: req.payload,
			}),
		});
	}

	async fetchRemoteManifest<T = Record<string, unknown>>(req: LanBridgeManifestRequest): Promise<T> {
		return this.requestJson<T>("/bridge/manifest", {
			method: "POST",
			body: JSON.stringify(req),
		});
	}

	async downloadRemoteFile(req: LanBridgeDownloadFileRequest): Promise<LanBridgeDownloadFileResponse> {
		return this.requestJson<LanBridgeDownloadFileResponse>("/bridge/download-file", {
			method: "POST",
			body: JSON.stringify(req),
		});
	}

	async health(): Promise<{ ok: boolean; peerKeyId?: string }> {
		return this.requestJson<{ ok: boolean; peerKeyId?: string }>("/bridge/health", { method: "GET" });
	}

	async pairWithPeer(req: {
		host: string;
		port: number;
		token: string;
		peerKeyId: string;
		displayName?: string;
		certSha256?: string;
	}): Promise<Record<string, unknown>> {
		return this.requestJson<Record<string, unknown>>("/bridge/pair", {
			method: "POST",
			body: JSON.stringify(req),
		});
	}

	async requestPeerJson<T = unknown>(req: {
		host: string;
		port: number;
		peerKeyId: string;
		path: string;
		method?: string;
		body?: unknown;
	}): Promise<T> {
		return this.requestJson<T>("/bridge/request", {
			method: "POST",
			body: JSON.stringify({
				host: req.host,
				port: req.port,
				peerKeyId: req.peerKeyId,
				path: req.path,
				method: req.method ?? "GET",
				...(req.body !== undefined ? { body: req.body } : {}),
			}),
		});
	}
}

export function createLanBridgeClient(options: LanClientOptions = {}): LanBridgeClient {
	return new LanBridgeClient(options);
}
