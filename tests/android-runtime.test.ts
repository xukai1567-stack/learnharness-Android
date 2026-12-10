import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { downloadFile } from '../components/artifacts/download.ts';
import { sanitizeAttachmentFilename, saveAndroidAttachmentChunk, saveAndroidAttachments } from '../src/server/android-attachments.ts';

const { authorized, ensureBuiltinPlugins, installAndroidLinkFallback } = createRequire(import.meta.url)('../android/runtime/entry.cjs');
test('Android local server requires its per-launch capability and exact host/origin', () => {
    const token = 'a'.repeat(64);
    const headers = { host: '127.0.0.1:49152', cookie: `other=value; lh_android=${token}`, origin: 'http://127.0.0.1:49152' };
    assert.equal(authorized({ headers }, 49152, token), true);
    assert.equal(authorized({ headers: { ...headers, origin: undefined } }, 49152, token), true);
    for (const changes of [{ cookie: '' }, { cookie: `lh_android=${'b'.repeat(64)}` }, { cookie: 'lh_android=a' }, { host: 'evil.test:49152' }, { origin: 'https://evil.test' }]) {
        assert.equal(authorized({ headers: { ...headers, ...changes } }, 49152, token), false);
    }
    assert.equal(authorized({ headers }, 49152, ''), false);
});

test('Android artifact downloads reach the native document picker without creating a blob URL', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    let saved: unknown;
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { lhAndroidSaveText: (...args: unknown[]) => { saved = args; } } });
    try {
        downloadFile('figure.svg', '<svg/>', 'image/svg+xml');
        assert.deepEqual(saved, ['figure.svg', '<svg/>', 'image/svg+xml']);
    } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
    }
});

test('Android binary artifact downloads encode bytes as base64 for the native picker', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    let saved: unknown;
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { lhAndroidSaveBase64: (...args: unknown[]) => { saved = args; } } });
    try {
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        downloadFile('drawing.png', bytes, 'image/png');
        assert.deepEqual(saved, ['drawing.png', 'iVBORw==', 'image/png']);
    } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
    }
});

test('Android session attachments sanitize filenames and persist into profile/imports', async () => {
    assert.equal(sanitizeAttachmentFilename('../数学笔记/微积分.pdf'), '微积分.pdf');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-attach-'));
    try {
        const file = new File(['hello notes'], '微积分.md', { type: 'text/markdown' });
        const paths = await saveAndroidAttachments([file], tmpHome);
        assert.equal(paths.length, 1);
        assert.equal(paths[0], path.join(tmpHome, 'imports', '微积分.md'));
        assert.equal(fs.readFileSync(paths[0]!, 'utf8'), 'hello notes');
    } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('Android chunked session attachments reassemble arbitrarily large files without buffering', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-chunk-'));
    try {
        const part1 = await saveAndroidAttachmentChunk({
            uploadId: 'upload-test-01',
            filename: '高等数学教材.pdf',
            chunkIndex: 0,
            chunkTotal: 2,
            chunk: Buffer.from('PART-ONE-'),
        }, tmpHome);
        assert.deepEqual(part1, { done: false, received: 1 });
        const part2 = await saveAndroidAttachmentChunk({
            uploadId: 'upload-test-01',
            filename: '高等数学教材.pdf',
            chunkIndex: 1,
            chunkTotal: 2,
            chunk: Buffer.from('PART-TWO'),
        }, tmpHome);
        assert.equal(part2.done, true);
        if (part2.done) {
            assert.equal(part2.path, path.join(tmpHome, 'imports', '高等数学教材.pdf'));
            assert.equal(fs.readFileSync(part2.path, 'utf8'), 'PART-ONE-PART-TWO');
        }
    } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('Android built-in plugins auto-install and enable once while respecting user disable', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-builtin-'));
    try {
        const serverDir = path.join(tmp, 'server');
        const dataDir = path.join(tmp, 'data');
        const srcDist = path.join(serverDir, 'builtin-plugins', 'zh-cn-ui', 'dist');
        fs.mkdirSync(srcDist, { recursive: true });
        fs.writeFileSync(path.join(srcDist, 'manifest.json'), JSON.stringify({ id: 'zh-cn-ui', version: '1.1.0' }));
        ensureBuiltinPlugins(dataDir, serverDir);
        assert.equal(fs.existsSync(path.join(dataDir, 'plugins', 'zh-cn-ui', 'dist', 'manifest.json')), true);
        const state1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugins-state.json'), 'utf8'));
        assert.equal(state1.communityEnabled, true);
        assert.equal(state1.enabled['zh-cn-ui'], true);

        // User explicitly disables it -> must NOT be re-enabled on next boot.
        state1.enabled['zh-cn-ui'] = false;
        fs.writeFileSync(path.join(dataDir, 'plugins-state.json'), JSON.stringify(state1));
        ensureBuiltinPlugins(dataDir, serverDir);
        const state2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugins-state.json'), 'utf8'));
        assert.equal(state2.enabled['zh-cn-ui'], false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Android link fallback handles SELinux EACCES across sync/callback/promises while preserving EEXIST', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-link-fallback-'));
    try {
        const makeDenied = () => Object.assign(new Error('EACCES: permission denied, link'), { code: 'EACCES' });
        const mockFs = {
            constants: fs.constants,
            lstatSync: fs.lstatSync,
            copyFileSync: fs.copyFileSync,
            chmodSync: fs.chmodSync,
            linkSync: (_src: string, _dst: string) => { throw makeDenied(); },
            link: (_src: string, _dst: string, cb: (err?: unknown) => void) => cb(makeDenied()),
            promises: {
                lstat: fs.promises.lstat,
                copyFile: fs.promises.copyFile,
                chmod: fs.promises.chmod,
                link: async (_src: string, _dst: string) => { throw makeDenied(); },
            },
        };
        installAndroidLinkFallback(mockFs);
        // Idempotent second install does not double-wrap.
        installAndroidLinkFallback(mockFs);

        const srcSync = path.join(tmp, 'src-sync.tmp');
        const dstSync = path.join(tmp, 'dst-sync.json');
        fs.writeFileSync(srcSync, '{"ok":1}', 'utf8');
        mockFs.linkSync(srcSync, dstSync);
        assert.equal(fs.readFileSync(dstSync, 'utf8'), '{"ok":1}');
        assert.throws(() => mockFs.linkSync(srcSync, dstSync), { code: 'EEXIST' });

        const srcPromise = path.join(tmp, 'src-promise.tmp');
        const dstPromise = path.join(tmp, 'dst-promise.json');
        fs.writeFileSync(srcPromise, '{"ok":2}', 'utf8');
        await mockFs.promises.link(srcPromise, dstPromise);
        assert.equal(fs.readFileSync(dstPromise, 'utf8'), '{"ok":2}');
        await assert.rejects(() => mockFs.promises.link(srcPromise, dstPromise), { code: 'EEXIST' });

        const srcCb = path.join(tmp, 'src-cb.tmp');
        const dstCb = path.join(tmp, 'dst-cb.json');
        fs.writeFileSync(srcCb, '{"ok":3}', 'utf8');
        await new Promise<void>((resolve, reject) => {
            mockFs.link(srcCb, dstCb, (err?: unknown) => (err ? reject(err) : resolve()));
        });
        assert.equal(fs.readFileSync(dstCb, 'utf8'), '{"ok":3}');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
