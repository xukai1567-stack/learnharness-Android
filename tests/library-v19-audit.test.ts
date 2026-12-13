import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { PATCH as patchLibrarySettings } from "../app/api/library/settings/route";
import { LibraryManager } from "../src/server/library/manager";

function buildMinimalZip(mdContent: string): Buffer {
	const entries = [
		{ name: "doc/full.md", data: Buffer.from(mdContent, "utf8") },
		{
			name: "doc/content_list.json",
			data: Buffer.from(JSON.stringify([{ type: "text", text: mdContent, page_idx: 0 }]), "utf8"),
		},
	];
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const compressed = deflateRawSync(e.data);
		const crc = crc32(e.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(e.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		locals.push(local, nameBuf, compressed);

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(8, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(compressed.length, 20);
		cd.writeUInt32LE(e.data.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		cds.push(cd, nameBuf);
		offset += local.length + nameBuf.length + compressed.length;
	}
	const cdBuf = Buffer.concat(cds);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("Audit fixes: MinerU customToken binding & upload interruption recovery", () => {
	it("preserves old customBaseUrl binding when adding official MinerU tokens after changing customBaseUrl", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-audit-auth-"));
		const prevData = process.env.LEARNHARNESS_DATA_DIR;
		process.env.LEARNHARNESS_DATA_DIR = tmp;
		try {
			// 1. Save customBaseUrl = old-server and customToken = old-secret
			const r1 = await patchLibrarySettings(
				new Request("http://localhost/api/library/settings", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						settings: { customBaseUrl: "https://old.example.com" },
						customToken: "old-secret-token",
					}),
				}),
			);
			assert.equal(r1.status, 200);
			const j1 = (await r1.json()) as { auth: { customBaseUrl: string; hasCustomToken: boolean } };
			assert.equal(j1.auth.customBaseUrl, "https://old.example.com");
			assert.equal(j1.auth.hasCustomToken, true);

			// 2. Change customBaseUrl to new-server AND add an official MinerU token (without touching customToken)
			const r2 = await patchLibrarySettings(
				new Request("http://localhost/api/library/settings", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						settings: { customBaseUrl: "https://new.example.com" },
						addTokens: [{ label: "Official", token: "official-token-123" }],
					}),
				}),
			);
			assert.equal(r2.status, 200);
			const j2 = (await r2.json()) as {
				auth: { customBaseUrl: string; hasCustomToken: boolean; tokens: Array<{ label?: string }> };
			};
			// customBaseUrl on the stored credential MUST stay bound to old.example.com!
			assert.equal(j2.auth.customBaseUrl, "https://old.example.com");
			assert.equal(j2.auth.hasCustomToken, true);
			assert.equal(j2.auth.tokens.length, 1);

			// 3. Explicitly saving customToken binds it to new.example.com
			const r3 = await patchLibrarySettings(
				new Request("http://localhost/api/library/settings", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ customToken: "new-secret-token" }),
				}),
			);
			assert.equal(r3.status, 200);
			const j3 = (await r3.json()) as { auth: { customBaseUrl: string } };
			assert.equal(j3.auth.customBaseUrl, "https://new.example.com");
		} finally {
			if (prevData === undefined) delete process.env.LEARNHARNESS_DATA_DIR;
			else process.env.LEARNHARNESS_DATA_DIR = prevData;
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("does not persist remoteBatchId when MinerU PUT upload fails, so retry creates a fresh batch", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "lh-audit-upload-"));
		try {
			const pdfPath = path.join(tmp, "sample.pdf");
			await fsp.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");

			let initCalls = 0;
			let pollCalls = 0;
			let shouldFailPut = true;

			const fetcher: typeof fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.includes("/api/v4/file-urls/batch")) {
					initCalls++;
					return new Response(
						JSON.stringify({
							code: 0,
							data: {
								batch_id: `batch-${initCalls}`,
								file_urls: [`https://upload.example.com/put-${initCalls}`],
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.startsWith("https://upload.example.com/put-")) {
					if (shouldFailPut) {
						return new Response("network reset", { status: 500 });
					}
					return new Response("", { status: 200 });
				}
				if (url.includes("/api/v4/extract-results/batch/")) {
					pollCalls++;
					assert.ok(url.endsWith("batch-2"), `Should only poll uploaded batch-2, got ${url}`);
					return new Response(
						JSON.stringify({
							code: 0,
							data: {
								extract_result: [
									{
										state: "done",
										full_zip_url: "https://cdn.example.com/result.zip",
									},
								],
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url === "https://cdn.example.com/result.zip") {
					const zipBytes = buildMinimalZip("# Page 1\nHello");
					return new Response(new Uint8Array(zipBytes), { status: 200 });
				}
				throw new Error(`Unexpected fetch URL: ${url} (${init?.method ?? "GET"})`);
			};

			const mgr = new LibraryManager({
				rootDir: tmp,
				fetcher,
				pollIntervalMs: 1,
				getAuth: () => ({ tokens: [{ id: "t1", token: "tok-1" }] }),
			});
			const { document: doc } = await mgr.importFileFromPath({
				sourcePath: pdfPath,
				title: "sample.pdf",
			});

			// First attempt: PUT fails -> job fails, remoteBatchId MUST remain null
			const { job: job1 } = await mgr.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud" },
				userConsented: true,
			});
			const failedJob = await mgr.waitForJob(job1.id, 15_000);
			assert.equal(failedJob.state, "failed");
			assert.equal(failedJob.remoteBatchId, null);
			assert.equal(pollCalls, 0);

			// Second attempt: PUT succeeds -> creates batch-2 and polls batch-2
			shouldFailPut = false;
			const { job: job2 } = await mgr.enqueueParse({
				docId: doc.id,
				options: { provider: "mineru-cloud" },
				userConsented: true,
			});
			const doneJob = await mgr.waitForJob(job2.id, 15_000);
			assert.equal(doneJob.state, "completed");
			assert.equal(doneJob.remoteBatchId, "batch-2");
			assert.equal(initCalls, 2);
			assert.ok(pollCalls >= 1);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});
