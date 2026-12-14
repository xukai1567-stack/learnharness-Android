const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');

// The capability lives only for this service run; other apps cannot use the local API.
function authorized(request, port, token, lanToken = process.env.LH_LAN_INTERNAL_TOKEN) {
    if (!token || token.length !== 64 || request.headers.host !== `127.0.0.1:${port}`) return false;
    const reqUrl = String(request.url || '');
    if (lanToken && reqUrl.startsWith('/api/lan/internal/') && !reqUrl.includes('..')) {
        const authHeader = String(request.headers.authorization || '');
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const xToken = String(request.headers['x-lh-internal-token'] || '').trim();
        const candidate = bearer || xToken;
        const actualLan = Buffer.from(candidate);
        const expectedLan = Buffer.from(lanToken);
        if (actualLan.length === expectedLan.length && timingSafeEqual(actualLan, expectedLan)) {
            return true;
        }
    }
    const origin = request.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${port}`) return false;
    const cookie = (request.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('lh_android='));
    const actual = Buffer.from(cookie?.slice('lh_android='.length) || '');
    const expected = Buffer.from(token);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function recoverDataRestore(dataDir) {
    if (!dataDir) return;
    const parent = path.dirname(dataDir);
    const journalFile = path.join(parent, `.${path.basename(dataDir)}.lh-restore.json`);
    let journal;
    try { journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')); } catch { return; }
    const prefix = `.${path.basename(dataDir)}.lh-restore-`;
    if (!journal || journal.version !== 1 || typeof journal.stage !== 'string' || typeof journal.previous !== 'string'
        || path.basename(journal.stage) !== journal.stage || path.basename(journal.previous) !== journal.previous
        || !journal.stage.startsWith(`${prefix}stage-`) || !journal.previous.startsWith(`${prefix}previous-`)
        || !/^[-A-Za-z0-9]+$/.test(journal.stage.slice(`${prefix}stage-`.length))
        || !/^[-A-Za-z0-9]+$/.test(journal.previous.slice(`${prefix}previous-`.length))
        || !['prepared', 'committed'].includes(journal.phase)) return;
    const stage = path.join(parent, journal.stage);
    const previous = path.join(parent, journal.previous);
    const hasStage = fs.existsSync(stage);
    const hasPrevious = fs.existsSync(previous);
    if (journal.phase === 'prepared' && hasPrevious) {
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.renameSync(previous, dataDir);
    } else if (journal.phase === 'committed' && !fs.existsSync(dataDir)) {
        if (hasStage) fs.renameSync(stage, dataDir);
        else if (hasPrevious) fs.renameSync(previous, dataDir);
    }
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(previous, { recursive: true, force: true });
    fs.rmSync(journalFile, { force: true });
}

function compareSemver(a, b) {
    const pa = String(a || '').split('.').map(n => Number(n) || 0);
    const pb = String(b || '').split('.').map(n => Number(n) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

function ensureBuiltinPlugins(dataDir, serverDir) {
    if (!dataDir) return;
    const builtinRoot = path.join(serverDir, 'builtin-plugins');
    if (!fs.existsSync(builtinRoot)) return;
    let ids;
    try { ids = fs.readdirSync(builtinRoot); } catch { return; }
    const pluginsDir = path.join(dataDir, 'plugins');
    const stateFile = path.join(dataDir, 'plugins-state.json');
    let state = null;
    try {
        state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { version: 1, communityEnabled: true, enabled: {}, catalog: {} };
    } catch { state = null; }
    let stateChanged = false;
    for (const id of ids) {
        const srcDist = path.join(builtinRoot, id, 'dist');
        const srcManifestPath = path.join(srcDist, 'manifest.json');
        if (!fs.existsSync(srcManifestPath)) continue;
        try {
            const bundledVer = JSON.parse(fs.readFileSync(srcManifestPath, 'utf8')).version;
            const targetPlugin = path.join(pluginsDir, id);
            const targetDist = path.join(targetPlugin, 'dist');
            const targetManifestPath = path.join(targetDist, 'manifest.json');
            let currentVer = null;
            if (fs.existsSync(targetManifestPath)) {
                try { currentVer = JSON.parse(fs.readFileSync(targetManifestPath, 'utf8')).version; } catch {}
            }
            if (!currentVer || (bundledVer && compareSemver(bundledVer, currentVer) > 0)) {
                fs.mkdirSync(targetPlugin, { recursive: true });
                fs.rmSync(targetDist, { recursive: true, force: true });
                fs.cpSync(srcDist, targetDist, { recursive: true });
            }
            if (state && typeof state === 'object') {
                if (state.version === undefined) { state.version = 1; stateChanged = true; }
                if (state.communityEnabled === undefined) { state.communityEnabled = true; stateChanged = true; }
                if (!state.enabled || typeof state.enabled !== 'object') { state.enabled = {}; stateChanged = true; }
                if (!state.catalog || typeof state.catalog !== 'object') { state.catalog = {}; stateChanged = true; }
                if (!(id in state.enabled)) { state.enabled[id] = true; stateChanged = true; }
            }
        } catch { /* Never block server boot on a built-in plugin error. */ }
    }
    if (stateChanged && state) {
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            const tmp = path.join(dataDir, '.plugins-state.json.tmp');
            fs.writeFileSync(tmp, JSON.stringify(state, null, '\t'), 'utf8');
            fs.renameSync(tmp, stateFile);
        } catch {}
    }
}

const LINK_FALLBACK_INSTALLED = Symbol.for('learnharness.android.linkFallback');

function isLinkDeniedError(error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    return code === 'EACCES' || code === 'EPERM' || code === 'ENOSYS';
}

/**
 * Android SELinux blocks hard links (`link(2)`) inside app-private directories with EACCES.
 * Community plugins (e.g. question-patterns) use `fs.link` / `fs.linkSync` / `fs.promises.link`
 * for exclusive atomic writes (`write tmp` -> `link(tmp, target)` -> `unlink(tmp)`).
 * Fall back to exclusive copy (`COPYFILE_EXCL`) only when `link` is denied, preserving EEXIST semantics.
 */
function installAndroidLinkFallback(fsMod = fs) {
    if (!fsMod || fsMod[LINK_FALLBACK_INSTALLED]) return fsMod;
    const origLinkSync = fsMod.linkSync;
    const origLink = fsMod.link;
    const origPromisesLink = fsMod.promises && fsMod.promises.link;
    const exclFlag = (fsMod.constants && fsMod.constants.COPYFILE_EXCL) || fs.constants.COPYFILE_EXCL;

    if (typeof origLinkSync === 'function') {
        fsMod.linkSync = function linkSyncWithAndroidFallback(existingPath, newPath) {
            try {
                return origLinkSync.call(this, existingPath, newPath);
            } catch (error) {
                if (!isLinkDeniedError(error)) throw error;
                const stat = fsMod.lstatSync(existingPath);
                if (stat.isDirectory()) throw error;
                fsMod.copyFileSync(existingPath, newPath, exclFlag);
                try { fsMod.chmodSync(newPath, stat.mode & 0o777); } catch {}
            }
        };
    }

    async function fallbackCopyExclAsync(existingPath, newPath, originalError) {
        const stat = await fsMod.promises.lstat(existingPath);
        if (stat.isDirectory()) throw originalError;
        await fsMod.promises.copyFile(existingPath, newPath, exclFlag);
        try { await fsMod.promises.chmod(newPath, stat.mode & 0o777); } catch {}
    }

    if (fsMod.promises && typeof origPromisesLink === 'function') {
        fsMod.promises.link = async function linkPromisesWithAndroidFallback(existingPath, newPath) {
            try {
                return await origPromisesLink.call(this, existingPath, newPath);
            } catch (error) {
                if (!isLinkDeniedError(error)) throw error;
                await fallbackCopyExclAsync(existingPath, newPath, error);
            }
        };
    }

    if (typeof origLink === 'function') {
        fsMod.link = function linkWithAndroidFallback(existingPath, newPath, callback) {
            return origLink.call(this, existingPath, newPath, (error) => {
                if (!error || !isLinkDeniedError(error)) {
                    if (typeof callback === 'function') callback(error);
                    return;
                }
                fallbackCopyExclAsync(existingPath, newPath, error).then(
                    () => { if (typeof callback === 'function') callback(null); },
                    (fallbackErr) => { if (typeof callback === 'function') callback(fallbackErr); },
                );
            });
        };
    }

    Object.defineProperty(fsMod, LINK_FALLBACK_INSTALLED, { value: true, enumerable: false });
    return fsMod;
}

module.exports = { authorized, recoverDataRestore, ensureBuiltinPlugins, installAndroidLinkFallback };

if (require.main === module) {
    installAndroidLinkFallback(fs);
    const port = Number(process.env.PORT);
    const token = process.env.LH_ANDROID_TOKEN;
    if (!Number.isInteger(port) || port < 1024 || !token || token.length !== 64) throw new Error('Missing Android runtime capability');
    recoverDataRestore(process.env.LH_DATA_DIR);
    ensureBuiltinPlugins(process.env.LH_DATA_DIR, __dirname);
    const emit = http.Server.prototype.emit;
    http.Server.prototype.emit = function (event, ...args) {
        if ((event === 'request' || event === 'upgrade') && this.address()?.port === port && !authorized(args[0], port, token)) {
            if (event === 'upgrade') args[1].destroy();
            else { args[1].writeHead(403, { 'Cache-Control': 'no-store' }); args[1].end('Open LearnHarness from its app.'); }
            return true;
        }
        return emit.call(this, event, ...args);
    };
    // ZIP assets cannot carry the package-directory symlinks generated by Turbopack.
    for (const [relative, link] of Object.entries(require('./android-symlinks.json'))) {
        const target = path.join(__dirname, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try { fs.symlinkSync(link, target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    process.chdir(__dirname);
    import('./server.js').catch(error => { console.error(error); process.exit(1); });
}
