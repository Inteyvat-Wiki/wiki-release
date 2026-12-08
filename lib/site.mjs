import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { hash, hashFile, positive, provenancePath, safeUrl, sha, readJson } from './model.mjs';
import { poll } from './io.mjs';
import { publishedLocales, uploadLimits } from './export-protocol.mjs';

export const magic = Buffer.from('INTEYVAT-WIKI-DATA/1\n');
export const { maxManifestBytes } = uploadLimits;
const { maxFiles, maxFileBytes, maxTotalBytes } = uploadLimits;
const jsonRoots = new Set(['common', ...publishedLocales]);
export function dataPath(file) {
    if (typeof file !== 'string' || file.length > 512 || /[^a-zA-Z0-9._/-]/.test(file)) return false;
    const parts = file.split('/');
    if (parts.length < 2 || parts.some(part => !part || part.endsWith('.')
        || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return false;
    return parts[0] === 'images' ? file.endsWith('.png') : jsonRoots.has(parts[0]) && file.endsWith('.json');
}
const closed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function checkManifest(v) {
    assert(closed(v, ['schema', 'totalBytes', 'files']) && v.schema === 1 && positive(v.totalBytes)
        && Array.isArray(v.files) && v.files.length > 0 && v.files.length <= maxFiles, 'Invalid release manifest');
    let last = '', bytes = 0;
    const paths = new Set();
    const directories = new Set();
    for (const row of v.files) {
        assert(closed(row, ['path', 'size', 'sha256']) && dataPath(row.path) && positive(row.size)
            && row.size <= maxFileBytes && sha(row.sha256) && row.path > last, 'Invalid release file record');
        const folded = row.path.toLowerCase();
        assert(!paths.has(folded) && !directories.has(folded), 'Case-insensitive file collision');
        for (let i = folded.indexOf('/'); i !== -1; i = folded.indexOf('/', i + 1)) {
            const parent = folded.slice(0, i);
            assert(!paths.has(parent), 'File-directory collision');
            directories.add(parent);
        }
        paths.add(folded);
        last = row.path;
        bytes += row.size;
    }
    assert(v.totalBytes === bytes && bytes <= maxTotalBytes, 'Invalid manifest total');
    return v;
}
async function exportFiles(root) {
    const entries = [];
    let total = 0;
    async function collect(dir, prefix) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const relative = prefix + entry.name, absolute = path.join(dir, entry.name);
            if (entry.isDirectory()) await collect(absolute, relative + '/');
            else {
                assert(entry.isFile() && dataPath(relative), 'Unexpected file in export: ' + relative);
                if (relative === 'common/image-requests.json' || /^common\/[a-z_]+\/assets\.json$/.test(relative)) continue;
                const stat = await fs.lstat(absolute);
                assert(stat.isFile() && !stat.isSymbolicLink(), 'Unexpected link in export');
                assert(positive(stat.size) && stat.size <= maxFileBytes, 'Invalid export file size: ' + relative);
                total += stat.size;
                assert(total <= maxTotalBytes && entries.length < maxFiles, 'Export exceeds bundle limits');
                entries.push({ path: relative, size: stat.size });
            }
        }
    }
    assert((await fs.lstat(root)).isDirectory(), 'Invalid export root');
    await collect(root, '');
    entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return entries;
}
export async function dataManifest(root) {
    const entries = await exportFiles(root);
    const names = new Set(entries.map(row => row.path));
    const decode = new TextDecoder('utf-8', { fatal: true });
    for (const row of entries) {
        const input = await openExport(root, row);
        try {
            if (row.path.endsWith('.json')) {
                const bytes = await input.readFile();
                assert.equal(bytes.length, row.size, 'Export changed while preparing');
                let value;
                try { value = JSON.parse(decode.decode(bytes)); } catch { throw new Error('Invalid UTF-8 JSON in ' + row.path); }
                const values = [value];
                while (values.length) {
                    const value = values.pop();
                    if (typeof value === 'string') {
                        for (const [image] of value.matchAll(/\/images\/[^\s<>"'\[\](){}]+/g))
                            assert(dataPath(image.slice(1)) && names.has(image.slice(1)), 'Missing or invalid dataset image in ' + row.path + ': ' + image);
                    } else if (value && typeof value === 'object') {
                        for (const child of Object.values(value)) values.push(child);
                    }
                }
                row.sha256 = hash(bytes);
            } else {
                let size = 0;
                const digest = createHash('sha256');
                for await (const bytes of input.createReadStream({ autoClose: false })) {
                    size += bytes.length;
                    assert(size <= row.size, 'Export changed while preparing');
                    digest.update(bytes);
                }
                assert.equal(size, row.size, 'Export changed while preparing');
                row.sha256 = digest.digest('hex');
            }
        } finally { await input.close(); }
    }
    return checkManifest({ schema: 1, totalBytes: entries.reduce((sum, item) => sum + item.size, 0), files: entries });
}
async function openExport(root, row) {
    // Check every component, including junctions on Windows.
    let source = root;
    const parts = row.path.split('/');
    for (const dir of parts.slice(0, -1)) {
        source = path.join(source, dir);
        assert((await fs.lstat(source)).isDirectory(), 'Export parent changed type');
    }
    source = path.join(source, parts.at(-1));
    const before = await fs.lstat(source);
    assert(before.isFile() && before.size === row.size, 'Export file changed type or size');
    const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
        const after = await handle.stat();
        assert(after.isFile() && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => before[key] === after[key]), 'Export file changed while opening');
        return handle;
    } catch (error) { await handle.close(); throw error; }
}
async function json(response) {
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Wiki interface failed: HTTP ' + response.status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        assert(size <= 512 * 1024, 'Wiki interface response exceeded size limit');
        chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('Wiki interface returned invalid JSON'); }
}
export function site(origin, token) {
    const base = safeUrl(origin, 'site');
    assert(base.pathname === '/', 'Expected bare site origin');
    assert(sha(token), 'Expected Wiki upload token');
    return (route, options = {}) => {
        const url = new URL(route, base);
        assert.equal(url.origin, base.origin, 'Wiki interface must stay on its configured origin');
        return fetch(url, {
            redirect: 'error', method: options.method || 'GET', duplex: options.body ? 'half' : undefined,
            headers: { ...options.headers, Authorization: 'Bearer ' + token }, body: options.body,
            signal: AbortSignal.timeout(options.timeoutMs || 30_000),
        }).then(json);
    };
}
export async function waitForPreviewAdmin(api, opts) {
    // An empty slot deliberately has no readable menu until the first upload.
    await poll(async () => {
        const status = await api('/api/admin/data', {timeoutMs: 3000}).catch(() => undefined);
        return status?.schema === 1 && (status.releaseId === null || sha(status.releaseId));
    }, { ...opts, label: 'preview admin endpoint' });
}
export async function waitForData(api, ready, opts) {
    return poll(async () => {
        const status = await api('/api/admin/data');
        assert(status.schema === 1 && (status.releaseId === null || sha(status.releaseId)), 'Invalid site upload status');
        if (status.releaseId !== ready.baseline) {
            assert(sha(status.releaseId), 'Upload reverted to empty state');
            return status.releaseId;
        }
    }, { ...opts, label: 'candidate upload' });
}
export async function waitForSearch(api, releaseId, opts) {
    const before = await api('/api/admin/search');
    assert.equal(before.current, releaseId, 'Data changed before indexing');
    if (before.fresh !== true && before.buildingHere !== true) await api('/api/admin/search', { method: 'POST' });
    await poll(async () => {
        const state = await api('/api/admin/search');
        assert.equal(state.current, releaseId, 'Data changed while indexing');
        assert(state.failedRelease !== releaseId, 'Search index build failed');
        return state.fresh === true && state.index?.release === releaseId;
    }, { ...opts, label: 'search index for ' + releaseId });
}
export async function upload(api, data, manifest, baseline) {
    const plan = makeBundle(data, manifest);
    return publishBundle(api, plan, baseline);
}
export function makeBundle(data, manifest) {
    checkManifest(manifest);
    const encoded = Buffer.from(JSON.stringify(manifest));
    assert(encoded.length <= maxManifestBytes, 'Manifest exceeds bundle limit');
    const releaseId = hash(encoded);
    async function* stream() {
        assert((await fs.lstat(data)).isDirectory(), 'Export root changed type');
        const length = Buffer.alloc(4); length.writeUInt32BE(encoded.length);
        yield magic; yield length; yield encoded;
        for (const row of manifest.files) {
            const file = await openExport(data, row);
            let size = 0;
            const digest = createHash('sha256');
            try {
                for await (const bytes of file.createReadStream({ autoClose: false })) {
                    size += bytes.length;
                    assert(size <= row.size, 'Export file grew while uploading');
                    digest.update(bytes); yield bytes;
                }
            } finally { await file.close(); }
            assert(size === row.size && digest.digest('hex') === row.sha256, 'Export changed while uploading');
        }
        const current = await exportFiles(data);
        assert(current.length === manifest.files.length && current.every((row, i) =>
            row.path === manifest.files[i].path && row.size === manifest.files[i].size), 'Export inventory changed while uploading');
        yield Buffer.from(releaseId, 'hex');
    }
    return { manifest, releaseId, manifestBytes: encoded.length, size: magic.length + 4 + encoded.length + manifest.totalBytes + 32, stream };
}
export async function publishBundle(api, plan, baseline, opts = {}) {
    const { manifest, releaseId: id } = plan;
    assert(baseline === null || sha(baseline), 'Expected base release or none');
    const status = await api('/api/admin/data');
    const limits = status.limits;
    const limitKeys = ['maxTotalBytes', 'maxFiles', 'maxManifestBytes', 'maxFileBytes'];
    assert(closed(status, ['schema', 'releaseId', 'limits']) && status.schema === 1
        && (status.releaseId === null || sha(status.releaseId)) && closed(limits, limitKeys)
        && limitKeys.every(key => positive(limits[key])), 'Invalid upload status');
    if (status.releaseId === id) return id;
    assert.equal(status.releaseId, baseline, 'Upload base changed; do not overwrite it');
    assert(manifest.totalBytes <= limits.maxTotalBytes && manifest.files.length <= limits.maxFiles
        && plan.manifestBytes <= limits.maxManifestBytes && manifest.files.every(v => v.size <= limits.maxFileBytes), 'Dataset exceeds receiver limits');
    const body = Readable.from(plan.stream());
    let ended = false;
    body.once('end', () => { ended = true; });
    let result;
    try {
        result = await api('/api/admin/data', { method: 'POST', timeoutMs: opts.timeoutMs ?? 31 * 60_000,
            headers: { 'Content-Type': 'application/vnd.inteyvat-wiki.data-bundle',
                'Content-Length': String(plan.size),
                'x-wiki-base-release': baseline || 'none' }, body });
    } catch (error) {
        // Reconcile a lost response; never retransmit automatically.
        const current = await api('/api/admin/data').catch(() => undefined);
        if (current?.releaseId === id) return id;
        throw error;
    } finally { body.destroy(); }
    assert(ended && closed(result, ['schema', 'releaseId', 'totalBytes', 'fileCount'])
        && result.schema === 1 && result.releaseId === id &&
        result.totalBytes === manifest.totalBytes && result.fileCount === manifest.files.length, 'Wrong upload receipt');
    return id;
}
export async function installed(dataRoot, releaseId) {
    assert(sha(releaseId), 'Invalid installed release id');
    const dir = path.join(path.resolve(dataRoot) + '.publish', 'releases', releaseId);
    assert.equal(path.resolve(dir), await fs.realpath(dir), 'Release path must not contain symlinks');
    const file = path.join(dir, '.manifest.json');
    assert((await fs.lstat(file)).isFile(), 'Invalid installed release manifest');
    const bytes = await fs.readFile(file);
    assert.equal(hash(bytes), releaseId, 'Installed manifest does not identify the active release');
    const manifest = checkManifest(JSON.parse(bytes));
    const evidence = manifest.files.find(row => row.path === provenancePath);
    assert(evidence && evidence.size <= 8 * 1024 * 1024, 'Missing release provenance');
    const proof = path.join(dir, provenancePath);
    assert((await fs.lstat(proof)).isFile() && await hashFile(proof) === evidence.sha256, 'Installed provenance hash mismatch');
    return { dir, manifest, proof: await readJson(proof) };
}
export async function checkStoredFiles(release) {
    for (const row of release.manifest.files) {
        const file = path.join(release.dir, row.path);
        assert.equal(await fs.realpath(file), file, 'Symlink in staged data');
        const stat = await fs.stat(file);
        assert(stat.isFile() && stat.size === row.size && await hashFile(file) === row.sha256, 'Staged data changed: ' + row.path);
    }
}
