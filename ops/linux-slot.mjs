import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { checkStoredFiles, installed, site, waitForPreviewAdmin, waitForSearch } from '../lib/site.mjs';
import { hashFile, positive, readJson, safeUrl, sha, writeJson } from '../lib/model.mjs';
import { buildEnvironment, command, poll } from '../lib/io.mjs';
import { checkPreviewStorage } from './storage.mjs';

const [profileFile, action, ...args] = process.argv.slice(2);
const profile = await readJson(profileFile);
assert.equal(profile.schema, 1);
const state = path.resolve(profile.stateDir);
const slots = profile.slots;
const pointer = path.join(state, 'active.json');
const absent = async fn => { try { return await fn(); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
const stop = key => serviceCommand(key, 'stop');
const restart = key => serviceCommand(key, 'restart');
const steps = { timeoutMs: 120_000, intervalMs: 1000 };
const names = ['preview', 'a', 'b'];
assert(new Set(names.map(key => path.resolve(slot(key).dataRoot))).size === names.length &&
    new Set(names.map(key => slot(key).port)).size === names.length &&
    new Set(names.map(key => slot(key).unit)).size === names.length, 'Slots must use distinct data, ports and units');

function slot(key) {
    assert(names.includes(key), 'Unknown deployment slot');
    const unit = slots[key];
    assert(/^[A-Za-z0-9_.@-]+\.service$/.test(unit.unit), 'Expected a dedicated systemd unit');
    assert(positive(unit.port) && unit.port < 65536 && path.isAbsolute(unit.dataRoot), 'Invalid slot profile');
    return unit;
}
async function serviceCommand(key, verb) {
    assert(['stop','restart'].includes(verb));
    const systemctl = profile.systemctl || ['/usr/bin/systemctl'];
    assert(Array.isArray(systemctl) && path.isAbsolute(systemctl[0]));
    await command(systemctl[0], [...systemctl.slice(1), verb, slot(key).unit], { label: 'systemd ' + verb + ' ' + key });
}
async function replaceJson(target, body) {
    const staging = path.join(state, '.pointer-' + crypto.randomUUID());
    await writeJson(staging, body);
    await fs.chmod(staging, 0o644);
    await fs.rename(staging, target);
}
const origin = key => 'http://127.0.0.1:' + slot(key).port;
async function httpSmoke(key) {
    const url = origin(key) + '/api/menu';
    await poll(async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' }).catch(() => undefined);
        if (!response?.ok) return false;
        await response.arrayBuffer();
        return true;
    }, { ...steps, label: 'slot ' + key });
}
async function unpackApp(file, digest) {
    assert(sha(digest) && path.isAbsolute(file));
    assert.equal(await hashFile(file), digest, 'Application archive hash changed');
    const releases = path.join(state, 'apps');
    const target = path.join(releases, digest);
    await fs.mkdir(releases, { mode: 0o755, recursive: true });
    if (await absent(() => fs.lstat(target))) {
        assert.equal(await fs.realpath(target), target, 'Unexpected application path');
        assert.equal((await readJson(path.join(target, 'identity.json'))).sha256, digest, 'Existing application does not match');
        return target;
    }
    const staging = await fs.mkdtemp(path.join(releases, '.stage-'));
    const contents = (await command('/usr/bin/tar', ['-tzf', file], { capture: true })).stdout.toString().split('\n').filter(Boolean);
    assert(contents.length > 1 && contents.every(p => /^\.output(?:\/[A-Za-z0-9_.@/-]+)?\/?$/.test(p)
        && p.split('/').slice(1).every(part => part !== '..' && part !== '.')), 'Unexpected application archive path');
    const verbose = (await command('/usr/bin/tar', ['-tvzf', file], { capture: true })).stdout.toString().split('\n').filter(Boolean);
    assert(verbose.every(row => row.startsWith('-') || row.startsWith('d')), 'Links or special files in release application');
    await command('/usr/bin/tar', ['--no-same-owner', '--no-same-permissions', '-xzf', file, '-C', staging]);
    assert((await fs.lstat(path.join(staging, '.output/server/index.mjs'))).isFile());
    assert.equal(await hashFile(file), digest, 'Application archive changed during extraction');
    await writeJson(path.join(staging, 'identity.json'), { sha256: digest });
    await fs.chmod(staging, 0o755);
    await fs.rename(staging, target);
    return target;
}
function validateReportArgs(candidate, digest) { assert(sha(candidate) && sha(digest), 'Invalid slot arguments'); }
async function configure(key, candidate, app, release) {
    const unit = slot(key);
    await replaceJson(path.join(state, key + '.json'), {
        schema: 1, candidate, app, release, dataRoot: unit.dataRoot, port: unit.port,
    });
}
async function adminToken(key) {
    const file = slot(key).environmentFile;
    assert(path.isAbsolute(file), 'Missing slot environment file');
    const stat = await fs.lstat(file);
    assert(stat.isFile() && stat.size < 64 * 1024 && !(stat.mode & 0o077), 'Slot environment file must be private');
    const matches = [...(await fs.readFile(file, 'utf8')).matchAll(/^WIKI_UPLOAD_TOKEN=([a-f0-9]{64})$/gm)];
    assert.equal(matches.length, 1, 'Expected one upload token in slot environment');
    return matches[0][1];
}
async function selected() {
    const current = await absent(() => readJson(pointer));
    if (current) assert(['a', 'b'].includes(current.slot) && sha(current.candidate), 'Invalid active slot');
    return current;
}
async function stageData(key, sourceDir, releaseId) {
    assert(sha(releaseId) && path.isAbsolute(sourceDir));
    const unit = slot(key);
    assert.equal(path.basename(sourceDir), releaseId);
    const sourcePublish = path.dirname(path.dirname(sourceDir));
    assert(sourcePublish.endsWith('.publish'));
    const source = await installed(sourcePublish.slice(0, -'.publish'.length), releaseId);
    assert.equal(source.dir, sourceDir, 'Unexpected source release');
    const publish = unit.dataRoot + '.publish';
    const releases = path.join(publish, 'releases');
    const target = path.join(releases, releaseId);
    await fs.mkdir(releases, { mode: 0o755, recursive: true });
    if (!await absent(() => fs.lstat(target))) {
        const staging = await fs.mkdtemp(path.join(releases, '.stage-'));
        for (const row of source.manifest.files) {
            const output = path.join(staging, row.path);
            await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o755 });
            await fs.copyFile(path.join(source.dir, row.path), output, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            await fs.chmod(output, 0o644);
        }
        await fs.copyFile(path.join(source.dir, '.manifest.json'), path.join(staging, '.manifest.json'), constants.COPYFILE_EXCL);
        await fs.chmod(path.join(staging, '.manifest.json'), 0o644);
        await fs.chmod(staging, 0o755);
        await fs.rename(staging, target);
    }
    await checkStoredFiles(await installed(unit.dataRoot, releaseId));
    // Inactive slot only; temporary file is on the same filesystem as its pointer.
    const temp = path.join(publish, '.next-' + crypto.randomUUID());
    await writeJson(temp, { schema: 1, releaseId });
    await fs.chmod(temp, 0o644);
    await fs.rename(temp, path.join(publish, 'current.json'));
}

if (action === 'check-storage' || action === 'stage-preview') {
    const extra = profile.protectedDataRoots ?? [];
    assert(Array.isArray(extra) && extra.every(root => typeof root === 'string' && path.isAbsolute(root)),
        'Invalid protectedDataRoots; use absolute WIKI_DATA_ROOT values');
    await checkPreviewStorage(slot('preview').dataRoot, [slot('a').dataRoot, slot('b').dataRoot, ...extra]);
    if (action === 'check-storage') {
        console.log('Preview data and search do not share a visible backing disk with the configured production roots.');
        process.exit(0);
    }
}

await fs.mkdir(state, { recursive: true, mode: 0o755 });
if (action === 'stage-preview') {
    const [candidate, file, digest] = args;
    validateReportArgs(candidate, digest);
    const app = await unpackApp(file, digest);
    const descriptor = await absent(() => readJson(path.join(state, 'preview.json')));
    if (descriptor?.candidate !== candidate || descriptor.app !== app) {
        await configure('preview', candidate, app, null);
        await restart('preview');
    }
    await waitForPreviewAdmin(site(origin('preview'), await adminToken('preview')), steps);
} else if (action === 'check-preview') {
    const [address, report] = args;
    assert(safeUrl(address, 'preview checks').origin === safeUrl(profile.previewCheckOrigin, 'configured check origin').origin);
    assert(path.isAbsolute(profile.checkout) && path.isAbsolute(profile.browser));
    assert(sha(profile.harnessCommit, 40), 'Pin the reviewed Wiki acceptance harness commit');
    const revision = await command('git', ['rev-parse','HEAD'], { cwd: profile.checkout, capture: true });
    assert.equal(revision.stdout.toString().trim(), profile.harnessCommit, 'Acceptance harness checkout is not the trusted commit');
    const dirty = await command('git', ['status','--porcelain','--untracked-files=all','--','tests/deployment'],
        { cwd: profile.checkout, capture: true });
    assert.equal(dirty.stdout.length, 0, 'Acceptance harness checkout is dirty');
    await command(process.execPath, ['tests/deployment/run.mjs', address, '--phase', 'all', '--report', report],
        { cwd: profile.checkout, env: buildEnvironment({ WIKI_TEST_BROWSER: profile.browser }), label: 'Trusted full preview harness' });
} else if (['stage-production','check-production','switch-production'].includes(action)) {
    const [candidate, file, sourceDir, release, digest] = args;
    validateReportArgs(candidate, digest);
    assert(sha(release));
    const active = await selected();
    if (active?.candidate === candidate) {
        assert.equal(active.release, release, 'Existing candidate uses different data');
        await httpSmoke(active.slot);
    } else if (action === 'stage-production') {
        const key = active?.slot === 'a' ? 'b' : 'a';
        const app = await unpackApp(file, digest);
        await stop(key);
        await stageData(key, sourceDir, release);
        await configure(key, candidate, app, release);
        await restart(key);
        await httpSmoke(key);
        await replaceJson(path.join(state, 'staged.json'), { candidate, slot: key, release, digest, prior: active?.candidate || null });
    } else {
        const staged = await readJson(path.join(state, 'staged.json'));
        assert(staged.candidate === candidate && staged.release === release && staged.digest === digest && staged.prior === (active?.candidate || null)
            && ['a','b'].includes(staged.slot) && staged.slot !== active?.slot, 'Production stage or baseline changed');
        const api = site(origin(staged.slot), await adminToken(staged.slot));
        assert.equal((await api('/api/admin/data')).releaseId, release, 'Production stage serves the wrong release');
        await httpSmoke(staged.slot);
        if (action === 'check-production') {
            await waitForSearch(api, release, { timeoutMs: 45 * 60_000, intervalMs: 3000 });
            for (const route of ['/', '/api/map/scenes?lang=zh_hans', '/api/map/scenes?lang=en']) {
                const response = await fetch(origin(staged.slot) + route, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
                assert(response.ok, 'Production smoke failed at ' + route);
                await response.arrayBuffer();
            }
        } else {
            const search = await api('/api/admin/search');
            assert(search.current === release && search.fresh === true && search.index?.release === release, 'Production index not ready');
            await replaceJson(pointer, { candidate, release, slot: staged.slot });
        }
    }
} else throw new Error('Unknown Linux slot action');
