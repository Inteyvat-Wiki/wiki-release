import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { dataManifest, dataPath, makeBundle, publishBundle, site } from '../lib/site.mjs';
import { openBundle, writeBundle } from '../lib/offline.mjs';
import { publishedLocales, uploadLimits } from '../lib/export-protocol.mjs';

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-transfer-test-'));
    t.after(() => fs.rm(dir, {recursive: true, force: true}));
    const root = path.join(dir, 'export');
    await fs.mkdir(path.join(root, 'common', 'outfit'), {recursive: true});
    await fs.writeFile(path.join(root, 'common', 'menu.json'), '{}');
    await fs.writeFile(path.join(root, 'common', 'image-requests.json'), '{}');
    await fs.writeFile(path.join(root, 'common', 'outfit', 'assets.json'), '{}');
    return {dir, root};
}
async function collect(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}
test('offline pack keeps exact wire bytes, refuses overwrites and rejects payload corruption', async t => {
    const {dir, root} = await fixture(t);
    const target = path.join(dir, 'data.bundle'), plan = makeBundle(root, await dataManifest(root));
    assert.equal(plan.manifest.files.length, 1);
    await writeBundle(target, plan);
    const bytes = await fs.readFile(target);
    assert(bytes.equals(await collect(plan.stream())));
    await assert.rejects(writeBundle(target, plan), {code: 'EEXIST'});
    await assert.rejects(openBundle(target, '0'.repeat(64)), /expected release/);
    const opened = await openBundle(target, plan.releaseId);
    try { assert(bytes.equals(await collect(opened.stream()))); }
    finally { await opened.close(); }
    bytes[bytes.length - 33] ^= 1;
    await fs.writeFile(target, bytes);
    await assert.rejects(openBundle(target, plan.releaseId), /checksum mismatch/);
});
test('directory planning rejects nonportable files, missing image references and invalid UTF-8', async t => {
    const {root} = await fixture(t), menu = path.join(root, 'common/menu.json');
    for (const code of publishedLocales) assert(dataPath(code + '/book/items/one.json'));
    for (const key of ['common/../foo.json', 'images/CON.png', 'common/ab.json\n', '/en/foo.json', 'jp/something.json', 'ja/test.png'])
        assert.equal(dataPath(key), false);
    await fs.writeFile(menu, JSON.stringify({html: '<img src="/images/missing.png">'}));
    await assert.rejects(dataManifest(root), /Missing or invalid dataset image/);
    await fs.writeFile(menu, Buffer.from([0x22, 0xff, 0x22]));
    await assert.rejects(dataManifest(root), /Invalid UTF-8 JSON/);
    await fs.writeFile(menu, '{}');
    await fs.writeFile(path.join(root, 'common/extra.exe'), '!');
    await assert.rejects(dataManifest(root), /Unexpected file/);
});

test('upload limits fit a full language inventory without increasing the total data budget', async () => {
    assert(uploadLimits.maxFiles >= 15 * 26719 + 28106);
    assert(uploadLimits.maxManifestBytes >= 15 * 3931747 + 4777317);
    assert.equal(uploadLimits.maxTotalBytes, 20 * 1024 ** 3);
});
test('pack and streaming publication do not finish a bundle after export mutation', async t => {
    const {dir, root} = await fixture(t), target = path.join(dir, 'data.bundle');
    const plan = makeBundle(root, await dataManifest(root));
    await fs.writeFile(path.join(root, 'common/menu.json'), '[]');
    await assert.rejects(writeBundle(target, plan), /Export changed/);
    await fs.writeFile(path.join(root, 'common/menu.json'), '{}');
    await fs.writeFile(path.join(root, 'common/extra.json'), '{}');
    await assert.rejects(writeBundle(target, plan), /inventory changed/);
    await assert.rejects(fs.stat(target), {code: 'ENOENT'});
    assert.deepEqual(await fs.readdir(dir), ['export']);
});
test('manual upload detects server limits and rejects receipts before transmitting the whole body', async t => {
    const {root} = await fixture(t);
    const plan = makeBundle(root, await dataManifest(root));
    const limits = {maxFiles: 100, maxFileBytes: 1000, maxTotalBytes: 1000, maxManifestBytes: 5000};
    const queries = [];
    const api = async (_route, options) => {
        if (options?.method === 'POST') {
            queries.push(options.method);
            return {schema: 1, releaseId: plan.releaseId, totalBytes: plan.manifest.totalBytes, fileCount: plan.manifest.files.length};
        }
        return {schema: 1, releaseId: null, limits};
    };
    limits.maxTotalBytes = 1;
    await assert.rejects(publishBundle(api, plan, null), /receiver limits/);
    assert.deepEqual(queries, []);
    limits.maxTotalBytes = 1000;
    await assert.rejects(publishBundle(api, plan, null), /receipt/);
    assert.deepEqual(queries, ['POST']);
});
test('admin requests reject redirects and oversized responses without logging their content', async t => {
    const token = 'a'.repeat(64);
    let forwarded = false;
    const server = http.createServer((req, res) => {
        if (req.url === '/redirect') { res.writeHead(302, {location: '/forwarded'}).end(); return; }
        if (req.url === '/forwarded') forwarded = true;
        res.end(token + 'x'.repeat(600 * 1024));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const api = site('http://127.0.0.1:' + server.address().port, token);
    assert.throws(() => api('https://example.invalid/'), /configured origin/);
    await assert.rejects(api('/redirect'), error => !error.message.includes(token));
    assert.equal(forwarded, false);
    await assert.rejects(api('/large'), /exceeded size limit/);
});
