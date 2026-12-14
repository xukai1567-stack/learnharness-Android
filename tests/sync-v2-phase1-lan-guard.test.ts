import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { QdvlStore } from "../src/store/qdvl.ts";
import {
	assertWebdavAllowed,
	getSyncMode,
	getWebdavSwitchPreview,
	setSyncMode,
	WebdavBlockedError,
} from "../src/server/library/sync-mode.ts";
import {
	resolveRemoteReadingPositionMapping,
	syncHandoffWithWebDav,
} from "../src/server/library/handoff-sync.ts";
import {
	ensureWebDavDir,
	syncLibraryWithWebDav,
	testWebDavConnection,
} from "../src/server/library/webdav.ts";
import type { LibraryManager } from "../src/server/library/manager.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Sync 2.0 Phase 1: syncMode defaults, legacy preservation, and WebDAV switch preview", () => {
	const freshDir = makeTempDir("lh-sync-fresh-");
	assert.equal(getSyncMode(freshDir), "off");

	const legacyDir = makeTempDir("lh-sync-legacy-");
	fs.writeFileSync(
		path.join(legacyDir, "webdav-settings.json"),
		JSON.stringify({ baseUrl: "https://dav.example.com/lh", remotePath: "/lh" }),
		"utf8",
	);
	// Legacy webdav-settings.json no longer enables webdav
	assert.equal(getSyncMode(legacyDir), "off");

	setSyncMode("lan_only", freshDir);
	assert.equal(getSyncMode(freshDir), "lan_only");

	const store = new QdvlStore(path.join(freshDir, "qdvl.sqlite"));
	store.saveReadingPosition({
		docSha256: "aaa111",
		docTitle: "Anatomy.pdf",
		pageNo: 12,
		updatedAt: "2026-12-14T10:00:00.000Z",
	});
	const preview = getWebdavSwitchPreview({ rootDir: freshDir, qdvlStore: store });
	assert.equal(preview.currentMode, "lan_only");
	assert.equal(preview.targetMode, "webdav");
	assert.equal(preview.pendingOutboxCount >= 1, true);
	assert.equal(preview.readingPositionCount, 1);
	store.close();
});

test("Sync 2.0 Phase 1: lan_only and off strictly block all WebDAV requests (0 fetch calls)", async () => {
	const dir = makeTempDir("lh-sync-guard-");
	const store = new QdvlStore(path.join(dir, "qdvl.sqlite"));
	let fetchCalls = 0;
	const countingFetch: typeof fetch = async () => {
		fetchCalls += 1;
		throw new Error("fetch must not be called when WebDAV is blocked");
	};
	const fakeMgr = { rootDir: dir } as unknown as LibraryManager;

	for (const mode of ["off", "lan_only"] as const) {
		setSyncMode(mode, dir);
		assert.throws(() => assertWebdavAllowed(dir, "test"), WebdavBlockedError);

		await assert.rejects(
			() =>
				syncHandoffWithWebDav({
					rootDir: dir,
					qdvlStore: store,
					fetchImpl: countingFetch,
					settingsOverride: { baseUrl: "https://dav.example.com", remotePath: "/lh" },
				}),
			WebdavBlockedError,
		);
		await assert.rejects(
			() => syncLibraryWithWebDav(fakeMgr, { fetchImpl: countingFetch }),
			WebdavBlockedError,
		);
		await assert.rejects(
			() =>
				testWebDavConnection({
					baseUrl: "https://dav.example.com",
					remotePath: "/lh",
					username: "u",
					password: "p",
					fetchImpl: countingFetch,
					rootDir: dir,
				}),
			WebdavBlockedError,
		);
		await assert.rejects(
			() => ensureWebDavDir("https://dav.example.com", "/lh", {}, countingFetch, dir),
			WebdavBlockedError,
		);
	}

	assert.equal(fetchCalls, 0);
	store.close();
});

test("Sync 2.0 Phase 1: monotonic revision honors 201->56 and rejects stale/duplicate/clock-skew packets", () => {
	const dir = makeTempDir("lh-sync-rpos-");
	const store = new QdvlStore(path.join(dir, "qdvl.sqlite"));

	const p1 = store.saveReadingPosition({
		docSha256: "sha-book-1",
		docTitle: "Neuroanatomy.pdf",
		courseSyncId: "cs_neuro",
		pageNo: 201,
		updatedAt: "2026-12-14T10:00:00.000Z",
	});
	assert.equal(p1.revision, 1);
	assert.equal(p1.pageNo, 201);

	// User jumps back from P.201 -> P.56 (revision 2)
	const p2 = store.saveReadingPosition({
		docSha256: "sha-book-1",
		docTitle: "Neuroanatomy.pdf",
		courseSyncId: "cs_neuro",
		pageNo: 56,
		updatedAt: "2026-12-14T10:01:00.000Z",
	});
	assert.equal(p2.revision, 2);
	assert.equal(p2.pageNo, 56);

	// Stale packet with higher page (201) but lower revision (1) and even future clock skew must NOT regress
	const stale = store.saveReadingPosition(
		{
			docSha256: "sha-book-1",
			docTitle: "Neuroanatomy.pdf",
			courseSyncId: "cs_neuro",
			pageNo: 201,
			revision: 1,
			updatedAt: "2026-12-14T12:00:00.000Z",
		},
		{ fromRemote: true },
	);
	assert.equal(stale.pageNo, 56);
	assert.equal(stale.revision, 2);

	// Duplicate packet at same revision (2) with older/equal timestamp must NOT overwrite
	const dup = store.saveReadingPosition(
		{
			docSha256: "sha-book-1",
			docTitle: "Neuroanatomy.pdf",
			courseSyncId: "cs_neuro",
			pageNo: 99,
			revision: 2,
			updatedAt: "2026-12-14T10:01:00.000Z",
		},
		{ fromRemote: true },
	);
	assert.equal(dup.pageNo, 56);
	store.close();
});

test("Sync 2.0 Phase 1: dual-isolated docId mapping, needsCourseMapping, and no same-name different-sha merge", () => {
	const localDocs = [
		{
			docId: "local_doc_A",
			docSha256: "sha-identical",
			docTitle: "Atlas.pdf",
			courseId: "local_course_1",
			courseSyncId: "cs_shared_1",
			courseName: "Anatomy",
		},
		{
			docId: "local_doc_B",
			docSha256: "sha-identical",
			docTitle: "Atlas.pdf",
			courseId: "local_course_2",
			courseSyncId: "cs_independent_2",
			courseName: "Anatomy",
		},
	];

	// Exact courseSyncId + docSha256 maps to local_doc_A (never peer's docId)
	const mapped = resolveRemoteReadingPositionMapping(
		{
			docSha256: "sha-identical",
			docTitle: "Atlas.pdf",
			courseSyncId: "cs_shared_1",
			courseName: "Anatomy",
		},
		localDocs,
	);
	assert.equal(mapped.status, "mapped");
	assert.equal(mapped.localDocId, "local_doc_A");

	// Independent same-name course returns needsCourseMapping candidates
	const needsMap = resolveRemoteReadingPositionMapping(
		{
			docSha256: "sha-identical",
			docTitle: "Atlas.pdf",
			courseSyncId: "cs_other_peer",
			courseName: "Anatomy",
		},
		localDocs,
	);
	assert.equal(needsMap.status, "needsCourseMapping");
	assert.equal(needsMap.candidates?.length, 2);

	// Same-name book with different docSha256 is NEVER auto-merged
	const diffSha = resolveRemoteReadingPositionMapping(
		{
			docSha256: "sha-different",
			docTitle: "Atlas.pdf",
			courseSyncId: "cs_shared_1",
			courseName: "Anatomy",
		},
		localDocs,
	);
	assert.equal(diffSha.status, "unmatched");

	// Legacy SHA-only link resolution works when unique
	const legacy = resolveRemoteReadingPositionMapping(
		{ docSha256: "sha-identical", docTitle: "Atlas.pdf" },
		[localDocs[0]!],
	);
	assert.equal(legacy.status, "mapped");
	assert.equal(legacy.localDocId, "local_doc_A");
});

test("Sync 2.0 Phase 1: per-peer delivery acks isolated from WebDAV outbox + lan_peers & lan_course_grants CRUD", () => {
	const dir = makeTempDir("lh-sync-peers-");
	const store = new QdvlStore(path.join(dir, "qdvl.sqlite"));

	store.saveReadingPosition({
		docSha256: "sha-doc-x",
		docTitle: "X.pdf",
		pageNo: 10,
		updatedAt: "2026-12-14T10:00:00.000Z",
	});
	const outboxBefore = store.countPendingOutboxEvents();
	assert.equal(outboxBefore >= 1, true);

	// Per-peer ack must NOT touch WebDAV global outbox
	store.ackPeerDelivery({
		peerKeyId: "peer_tablet_b",
		originKeyId: "dev_phone_a",
		courseSyncId: "cs_1",
		docSha256: "sha-doc-x",
		ackedRevision: 3,
	});
	assert.equal(store.countPendingOutboxEvents(), outboxBefore);
	const ack = store.getPeerDeliveryAck("peer_tablet_b", "dev_phone_a", "cs_1", "sha-doc-x");
	assert.equal(ack?.ackedRevision, 3);

	// LAN peers & course grants CRUD
	const peer = store.upsertLanPeer({
		peerKeyId: "peer_tablet_b",
		displayName: "Tablet B",
		certSha256: "cert_abc",
	});
	assert.equal(peer.paused, false);
	assert.equal(peer.revokedAt, null);

	store.setLanPeerPaused("peer_tablet_b", true);
	assert.equal(store.getLanPeer("peer_tablet_b")?.paused, true);

	store.setLanCourseGrant("peer_tablet_b", "cs_1", true);
	assert.equal(store.isLanCourseAllowed("peer_tablet_b", "cs_1"), true);
	assert.equal(store.isLanCourseAllowed("peer_tablet_b", "cs_2"), false);

	store.revokeLanPeer("peer_tablet_b");
	assert.equal(store.listLanPeers().length, 0);
	assert.equal(store.listLanPeers({ includeRevoked: true }).length, 1);
	store.close();
});
