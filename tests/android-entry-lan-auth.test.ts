import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { authorized } = require("../android/runtime/entry.cjs") as {
	authorized: (
		req: { headers: Record<string, string | undefined>; url?: string },
		port: number,
		token: string,
		lanToken?: string,
	) => boolean;
};

const PORT = 43871;
const ANDROID_TOKEN = "a".repeat(64);
const LAN_TOKEN = "lan-secret-token-123456";

test("entry.cjs authorized() allows /api/lan/internal/* with valid Bearer or x-lh-internal-token", () => {
	assert.equal(
		authorized(
			{
				url: "/api/lan/internal/peer-paired",
				headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${LAN_TOKEN}` },
			},
			PORT,
			ANDROID_TOKEN,
			LAN_TOKEN,
		),
		true,
	);

	assert.equal(
		authorized(
			{
				url: "/api/lan/internal/exchange",
				headers: { host: `127.0.0.1:${PORT}`, "x-lh-internal-token": LAN_TOKEN },
			},
			PORT,
			ANDROID_TOKEN,
			LAN_TOKEN,
		),
		true,
	);
});

test("entry.cjs authorized() rejects invalid lanToken, traversal, or non-internal routes", () => {
	assert.equal(
		authorized(
			{
				url: "/api/lan/internal/exchange",
				headers: { host: `127.0.0.1:${PORT}`, authorization: "Bearer wrong-token" },
			},
			PORT,
			ANDROID_TOKEN,
			LAN_TOKEN,
		),
		false,
	);

	assert.equal(
		authorized(
			{
				url: "/api/lan/internal/../settings",
				headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${LAN_TOKEN}` },
			},
			PORT,
			ANDROID_TOKEN,
			LAN_TOKEN,
		),
		false,
	);

	assert.equal(
		authorized(
			{
				url: "/api/settings",
				headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${LAN_TOKEN}` },
			},
			PORT,
			ANDROID_TOKEN,
			LAN_TOKEN,
		),
		false,
	);
});
