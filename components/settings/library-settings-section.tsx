"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2Icon, ExternalLinkIcon, KeyRoundIcon, ShieldAlertIcon, Trash2Icon } from "lucide-react";
import type {
	BuiltinParserProviderId,
	LibraryParserSettings,
	MinerUCustomProtocol,
	MinerUModelVersion,
	ParserProviderInfo,
} from "@/src/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface LibraryAuthStatus {
	hasToken: boolean;
	tokenMask: string;
	hasCustomToken: boolean;
	customTokenMask: string;
	customBaseUrl: string;
}

export function LibrarySettingsSection() {
	const [settings, setSettings] = useState<LibraryParserSettings | null>(null);
	const [providers, setProviders] = useState<ParserProviderInfo[]>([]);
	const [auth, setAuth] = useState<LibraryAuthStatus | null>(null);
	const [tokenInput, setTokenInput] = useState("");
	const [customTokenInput, setCustomTokenInput] = useState("");
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/library/settings", { cache: "no-store" });
			if (!res.ok) throw new Error("Failed to load document parser settings");
			const data = (await res.json()) as {
				settings: LibraryParserSettings;
				providers: ParserProviderInfo[];
				auth: LibraryAuthStatus;
			};
			setSettings(data.settings);
			setProviders(data.providers);
			setAuth(data.auth);
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "加载配置失败" });
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const savePatch = async (payload: {
		settings?: Partial<LibraryParserSettings>;
		token?: string | null;
		customToken?: string | null;
	}, okMsg = "已保存") => {
		setSaving(true);
		setNotice(null);
		try {
			const res = await fetch("/api/library/settings", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			const data = (await res.json()) as {
				settings?: LibraryParserSettings;
				providers?: ParserProviderInfo[];
				auth?: LibraryAuthStatus;
				error?: string;
			};
			if (!res.ok) throw new Error(data.error || "保存失败");
			if (data.settings) setSettings(data.settings);
			if (data.providers) setProviders(data.providers);
			if (data.auth) setAuth(data.auth);
			if (payload.token !== undefined) setTokenInput("");
			if (payload.customToken !== undefined) setCustomTokenInput("");
			setNotice({ kind: "ok", text: okMsg });
		} catch (e) {
			setNotice({ kind: "err", text: e instanceof Error ? e.message : "保存失败" });
		} finally {
			setSaving(false);
		}
	};

	if (!settings) {
		return <p className="text-xs text-muted-foreground">正在加载文档解析配置…</p>;
	}

	return (
		<div className="space-y-6 text-xs">
			{notice && (
				<div
					role="status"
					className={
						notice.kind === "ok"
							? "flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-700 dark:text-emerald-300"
							: "flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
					}
				>
					<CheckCircle2Icon className="size-3.5 shrink-0" />
					<span>{notice.text}</span>
				</div>
			)}

			{/* Default Parser Provider */}
			<div className="space-y-2">
				<label className="block text-xs font-medium text-foreground">默认文档解析供应商</label>
				<div className="grid gap-2">
					{providers.map((p) => {
						const active = settings.defaultProvider === p.id;
						return (
							<button
								key={p.id}
								type="button"
								onClick={() => void savePatch({ settings: { defaultProvider: p.id as BuiltinParserProviderId } })}
								className={
									active
										? "flex flex-col items-start gap-0.5 rounded-md border border-foreground/40 bg-accent/60 px-3 py-2 text-left transition-colors"
										: "flex flex-col items-start gap-0.5 rounded-md border border-border px-3 py-2 text-left transition-colors hover:bg-accent/40"
								}
							>
								<div className="flex w-full items-center justify-between gap-2">
									<span className="font-medium text-foreground">{p.name}</span>
									<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
										{p.requiresCloudUpload ? "云端/远端" : "纯本地"}
									</span>
								</div>
								<span className="text-[11px] text-muted-foreground">{p.description}</span>
							</button>
						);
					})}
				</div>
			</div>

			{/* Official MinerU API Token */}
			<div className="space-y-2 rounded-md border border-border p-3">
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 font-medium text-foreground">
						<KeyRoundIcon className="size-3.5" />
						<span>MinerU 官方 API Token（mineru.net）</span>
					</div>
					<a
						href="https://mineru.net/doc/docs/"
						target="_blank"
						rel="noreferrer"
						className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
					>
						API 文档 <ExternalLinkIcon className="size-3" />
					</a>
				</div>
				<p className="text-[11px] text-muted-foreground">
					Token 保存在受保护的 <code className="font-mono">auth.json</code>（权限 0600），绝不写入 Git 仓库、普通导出文件或诊断日志。
				</p>
				{auth?.hasToken ? (
					<div className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2.5 py-1.5">
						<span className="font-mono text-[11px] text-foreground">已配置：{auth.tokenMask}</span>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={saving}
							onClick={() => void savePatch({ token: "" }, "已清除 MinerU API Token")}
							className="h-6 px-2 text-[11px] text-destructive hover:text-destructive"
						>
							<Trash2Icon className="mr-1 size-3" /> 清除
						</Button>
					</div>
				) : null}
				<div className="flex items-center gap-2">
					<Input
						type="password"
						autoComplete="off"
						placeholder={auth?.hasToken ? "输入新 Token 以覆盖…" : "粘贴 mineru.net API Token…"}
						value={tokenInput}
						onChange={(e) => setTokenInput(e.target.value)}
						className="h-8 text-xs font-mono"
					/>
					<Button
						type="button"
						size="sm"
						disabled={saving || !tokenInput.trim()}
						onClick={() => void savePatch({ token: tokenInput.trim() }, "MinerU API Token 已安全保存")}
						className="h-8 shrink-0 text-xs"
					>
						保存 Token
					</Button>
				</div>
			</div>

			{/* Custom MinerU Server */}
			<div className="space-y-3 rounded-md border border-border p-3">
				<div className="font-medium text-foreground">自定义 MinerU 服务端（可选）</div>
				<div className="space-y-1.5">
					<label className="block text-[11px] text-muted-foreground">服务地址（Base URL）</label>
					<div className="flex items-center gap-2">
						<Input
							type="url"
							placeholder="例如 https://my-mineru.example.com 或 http://192.168.1.50:8000"
							value={settings.customBaseUrl}
							onChange={(e) => setSettings({ ...settings, customBaseUrl: e.target.value })}
							className="h-8 text-xs font-mono"
						/>
						<Button
							type="button"
							size="sm"
							variant="secondary"
							disabled={saving}
							onClick={() => void savePatch({ settings: { customBaseUrl: settings.customBaseUrl } }, "自定义服务地址已保存")}
							className="h-8 shrink-0 text-xs"
						>
							保存地址
						</Button>
					</div>
				</div>

				<div className="space-y-1.5">
					<label className="block text-[11px] text-muted-foreground">接口协议模式</label>
					<div className="grid grid-cols-2 gap-2">
						{([
							{ id: "v4-compat", label: "v4 兼容协议（中转/反代）" },
							{ id: "mineru-api", label: "自建 mineru-api（/file_parse）" },
						] as const).map((opt) => (
							<button
								key={opt.id}
								type="button"
								onClick={() => void savePatch({ settings: { customProtocol: opt.id as MinerUCustomProtocol } })}
								className={
									settings.customProtocol === opt.id
										? "rounded-md border border-foreground/40 bg-accent/60 px-2.5 py-1.5 text-left text-[11px] font-medium"
										: "rounded-md border border-border px-2.5 py-1.5 text-left text-[11px] text-muted-foreground hover:bg-accent/40"
								}
							>
								{opt.label}
							</button>
						))}
					</div>
				</div>

				<div className="space-y-1.5">
					<label className="block text-[11px] text-muted-foreground">自定义服务端 Bearer Token（若服务端需要鉴权）</label>
					{auth?.hasCustomToken && (
						<div className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2.5 py-1.5">
							<span className="font-mono text-[11px]">已配置：{auth.customTokenMask}</span>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={saving}
								onClick={() => void savePatch({ customToken: "" }, "已清除自定义服务端 Token")}
								className="h-6 px-2 text-[11px] text-destructive"
							>
								清除
							</Button>
						</div>
					)}
					<div className="flex items-center gap-2">
						<Input
							type="password"
							autoComplete="off"
							placeholder="可选，绑定到当前自定义服务地址…"
							value={customTokenInput}
							onChange={(e) => setCustomTokenInput(e.target.value)}
							className="h-8 text-xs font-mono"
						/>
						<Button
							type="button"
							size="sm"
							variant="secondary"
							disabled={saving || !customTokenInput.trim()}
							onClick={() => void savePatch({ customToken: customTokenInput.trim() }, "自定义 Token 已保存")}
							className="h-8 shrink-0 text-xs"
						>
							保存
						</Button>
					</div>
				</div>
			</div>

			{/* Parse Parameters */}
			<div className="space-y-3 rounded-md border border-border p-3">
				<div className="font-medium text-foreground">默认解析参数</div>

				<div className="grid grid-cols-2 gap-3">
					<div className="space-y-1">
						<label className="block text-[11px] text-muted-foreground">解析模型（model_version）</label>
						<select
							value={settings.modelVersion}
							onChange={(e) => void savePatch({ settings: { modelVersion: e.target.value as MinerUModelVersion } })}
							className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
						>
							<option value="vlm">vlm（高精度多模态，推荐）</option>
							<option value="pipeline">pipeline（经典管线）</option>
							<option value="MinerU-HTML">MinerU-HTML（网页/HTML）</option>
						</select>
					</div>
					<div className="space-y-1">
						<label className="block text-[11px] text-muted-foreground">文档主语言（language）</label>
						<select
							value={settings.language}
							onChange={(e) => void savePatch({ settings: { language: e.target.value } })}
							className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
						>
							<option value="ch">中文 / 中英混合（ch）</option>
							<option value="en">英文（en）</option>
							<option value="japan">日文（japan）</option>
							<option value="korean">韩文（korean）</option>
						</select>
					</div>
				</div>

				<div className="grid gap-2 pt-1">
					<label className="flex items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-2">
						<div>
							<div className="font-medium text-foreground">强制 OCR（is_ocr）</div>
							<div className="text-[11px] text-muted-foreground">针对纯扫描版 PDF 或文字层损坏的教材开启</div>
						</div>
						<input
							type="checkbox"
							checked={settings.isOcr}
							onChange={(e) => void savePatch({ settings: { isOcr: e.target.checked } })}
							className="size-4 accent-foreground"
						/>
					</label>
					<label className="flex items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-2">
						<div>
							<div className="font-medium text-foreground">公式识别（enable_formula）</div>
							<div className="text-[11px] text-muted-foreground">将数学与理化公式转为 LaTeX</div>
						</div>
						<input
							type="checkbox"
							checked={settings.enableFormula}
							onChange={(e) => void savePatch({ settings: { enableFormula: e.target.checked } })}
							className="size-4 accent-foreground"
						/>
					</label>
					<label className="flex items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-2">
						<div>
							<div className="font-medium text-foreground">表格识别（enable_table）</div>
							<div className="text-[11px] text-muted-foreground">提取复杂多栏表格并保留表格图像</div>
						</div>
						<input
							type="checkbox"
							checked={settings.enableTable}
							onChange={(e) => void savePatch({ settings: { enableTable: e.target.checked } })}
							className="size-4 accent-foreground"
						/>
					</label>
				</div>
			</div>

			<div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-muted-foreground">
				<ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
				<span>
					隐私保护：每次使用云端或自定义远端解析前，系统都会弹窗展示目标服务器地址与待上传文件清单，经您明确确认后才会上传。原始教材与解析缓存保存在独立资料库目录，不会写入学习数据 Git 仓库或加密备份。
				</span>
			</div>
		</div>
	);
}
