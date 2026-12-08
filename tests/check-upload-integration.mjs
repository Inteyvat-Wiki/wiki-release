// Explicit opt-in integration against a built Wiki server, isolated to a fresh local directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {validateExport} from '../lib/wiki-data.mjs';
import {dataManifest, makeBundle, publishBundle, site, waitForPreviewAdmin} from '../lib/site.mjs';
import {publishedLocales, uploadLimits} from '../lib/export-protocol.mjs';
const transfer = fileURLToPath(new URL('../bin/wiki-data-transfer.mjs', import.meta.url));

async function main() {
    const {values} = parseArgs({options: {'server-entry': {type: 'string'}, 'wiki-data': {type: 'string'}, data: {type: 'string'}}});
    assert(values['server-entry'] && values['wiki-data'], 'Usage: npm run check:upload:integration -- --server-entry FILE --wiki-data CHECKOUT [--data COMPLETE_EXPORT]');
    const entry = path.resolve(values['server-entry']), consumer = path.resolve(values['wiki-data']);
    if (!fs.statSync(entry).isFile()) throw new Error('Built server entry does not exist');
    const require = createRequire(path.join(consumer, 'package.json'));
    assert.deepEqual(publishedLocales, require('@inteyvat-wiki/wiki-contracts/language').PUBLISHED_LANGUAGE_CODES,
        'Published language protocol differs between release tooling and Wiki-data');
    assert.deepEqual(uploadLimits, require('@inteyvat-wiki/wiki-contracts/upload').DEFAULT_UPLOAD_LIMITS,
        'Upload limits differ between release tooling and Wiki-data');
    const realData = values.data && path.resolve(values.data);
    const runRoot = os.tmpdir();
    const temp = fs.mkdtempSync(path.join(runRoot, 'wiki-upload-integration-'));
    let phase = 'startup', passed = false;
    function progress(next) { phase = next; if (realData) console.log(`${new Date().toISOString()} ${phase}`); }
    let child, exit;
    try {
        const fixture = realData ? {root: realData} : require('./scripts/tests/fixtures/upload_fixture.cjs').writeUploadFixture(path.join(temp, 'export'));
        const base = path.join(temp, 'server-data'); // First publication must work without a legacy data directory.
        const token = randomBytes(32).toString('hex');
        const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
        const port = probe.address().port;
        await new Promise(resolve => probe.close(resolve));
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WIKI_|NITRO_|NUXT_)/i.test(key)));
        child = spawn(process.execPath, [entry], {cwd: path.dirname(entry), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
            ...env, NODE_ENV: 'production', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port),
            WIKI_DATA_ROOT: base, WIKI_UPLOAD_TOKEN: token,
            UV_THREADPOOL_SIZE: '32',
            WIKI_UPLOAD_EXTEND_NODE_TIMEOUT: '1',
        }});
        // Drain without printing server output, which can contain deployment-specific configuration.
        child.stdout.resume(); child.stderr.resume();
        exit = once(child, 'exit');
        let startError; child.on('error', error => { startError = error; });
        const origin = `http://127.0.0.1:${port}`;
        const headers = {Authorization: `Bearer ${token}`};
        const get = (route, options = {}) => fetch(`${origin}${route}`, {...options, redirect: 'error', signal: AbortSignal.timeout(5000)});
        let ready = false;
        for (let attempt = 0; attempt < 200; attempt++) {
            if (startError || child.exitCode !== null) throw new Error('Built Wiki server could not start');
            try { if ((await get('/api/admin/data')).status === 401) { ready = true; break; } } catch { /* startup */ }
            await delay(100);
        }
        assert(ready, 'Built server did not become ready');
        assert.equal(fs.existsSync(`${base}.publish`), false, 'Unauthenticated requests must not create a store');
        const api = site(origin, token);
        await waitForPreviewAdmin(api, { timeoutMs: 2000, intervalMs: 25 });
        assert.equal((await (await get('/api/admin/data', {headers})).json()).releaseId, null);
        progress('validating-export');
        validateExport(consumer, fixture.root);
        const first = makeBundle(fixture.root, await dataManifest(fixture.root));
        const options = {timeoutMs: realData ? 1800000 : 30000};
        progress('first-publication');
        assert.equal(await publishBundle(api, first, null, options), first.releaseId);
        progress('verifying-first-publication');
        assert.equal(fs.existsSync(base), false, 'Publishing must not mutate the exporter/legacy directory');
        const firstMenu = await get('/api/menu');
        assert.equal(firstMenu.headers.get('x-inteyvat-data-release'), first.releaseId, 'Content API must identify its pinned release');
        assert.deepEqual(await firstMenu.json(), JSON.parse(fs.readFileSync(path.join(fixture.root, 'common/menu.json'))));
        assert.equal((await get('/api/map/task_dependencies')).status, 200);
        for (const lang of publishedLocales) {
            const localized = await get('/api/map/scenes?lang=' + lang);
            assert.equal(localized.status, 200, 'Expected a map response for ' + lang);
            assert.equal(localized.headers.get('x-inteyvat-data-release'), first.releaseId, lang);
            const body = await localized.json();
            if (!realData) assert.deepEqual(body, JSON.parse(fs.readFileSync(path.join(fixture.root, lang, 'map/scenes.json'))), lang);
        }
        const imagePath = first.manifest.files.find(file => file.path.startsWith('images/'))?.path;
        assert(imagePath, 'The integration dataset must contain a real image');
        const image = await get('/' + imagePath); assert.equal(image.status, 200);
        assert.deepEqual(Buffer.from(await image.arrayBuffer()), fs.readFileSync(path.join(fixture.root, imagePath)));
        const runTransfer = async (args, expected) => {
            const runner = spawn(process.execPath, [transfer, ...args], {
                cwd: temp, windowsHide: true, env: {...env, WIKI_UPLOAD_TOKEN: token}, stdio: ['ignore', 'pipe', 'inherit'],
            });
            const stopped = once(runner, 'close');
            const chunks = [];
            for await (const chunk of runner.stdout) chunks.push(chunk);
            assert.equal((await stopped)[0], 0, 'Manual transfer CLI failed');
            assert.equal(JSON.parse(Buffer.concat(chunks)).releaseId, expected, 'Unexpected manual transfer release id');
        };
        progress('repeated-cli-publication');
        await runTransfer(['upload', '--wiki-data', consumer, '--data', fixture.root, '--origin', origin, '--base', first.releaseId, '--apply'], first.releaseId);
        if (realData) {
            passed = true;
            console.log(JSON.stringify({scope: 'complete-export-local-upload', releaseId: first.releaseId,
                files: first.manifest.files.length, bytes: first.manifest.totalBytes, firstPublication: true,
                repeatedPublication: true, sourceUnchanged: true, remotePublished: false}));
            return; // Never modify a real input to fabricate another release.
        }
        fs.copyFileSync(path.join(fixture.root, 'images/test.png'), path.join(fixture.root, 'images/next.png'));
        fixture.write('common/menu.json', {character: {icon: '/images/next.png'}, weapon: {icon: '/images/next.png'}, artifact: {icon: '/images/next.png'}});
        const next = makeBundle(fixture.root, await dataManifest(fixture.root));
        assert.notEqual(next.releaseId, first.releaseId);
        const offline = path.join(temp, 'snapshot.bundle');
        await runTransfer(['pack', '--wiki-data', consumer, '--data', fixture.root, '--bundle', offline], next.releaseId);
        await runTransfer(['upload-bundle', '--bundle', offline, '--expected', next.releaseId, '--origin', origin, '--base', first.releaseId, '--apply'], next.releaseId);
        const nextMenu = await get('/api/menu');
        assert.equal(nextMenu.headers.get('x-inteyvat-data-release'), next.releaseId, 'The next response must identify the new release');
        assert.equal((await nextMenu.json()).character.icon, '/images/next.png');
        assert.equal((await get('/images/next.png')).status, 200);
        assert(fs.existsSync(path.join(`${base}.publish`, 'releases', first.releaseId)), 'Old release is retained');
        assert.equal((await (await get('/api/admin/data', {headers})).json()).releaseId, next.releaseId);
        console.log('Built-server upload integration passed: first publication, auth, JSON/images/maps, manual CLI repeat and next offline release. Synthetic data only.');
    } finally {
        if (child && child.exitCode === null) { child.kill(); await exit; }
        assert.equal(path.dirname(temp), runRoot);
        if (realData) {
            fs.writeFileSync(path.join(temp, 'integration.json'), JSON.stringify({scope: 'complete-export-local-upload',
                source: realData, phase, passed, finishedAt: new Date().toISOString()}, null, 2) + '\n');
            console.log(`Local deployment evidence retained at ${temp}`);
        } else fs.rmSync(temp, {recursive: true, force: true});
    }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
