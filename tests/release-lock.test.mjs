import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {hash, lockedHistory, repos, validateLock} from '../lib/model.mjs';
import {fixtureResources, sampleVersions} from './fixture-versions.mjs';

test('new release lock lives in the data checkout and contains discovered versions and hashes, not local input paths', async t => {
    if (process.platform !== 'win32' && spawnSync('bsdtar', ['--version']).status !== 0) {
        t.skip('CLI requires bsdtar on Linux; the archive and version comparison are tested separately');
        return;
    }
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-lock-test-')));
    t.after(() => fs.rm(root, {recursive: true, force: true}));
    const data = path.join(root, 'wiki-data'), own = path.join(data, 'release');
    await fs.mkdir(own, {recursive: true});
    const {inputs} = await fixtureResources(root), sample = inputs['asset-map'];
    const upstream = Object.fromEntries(Object.keys(repos).filter(key => key !== 'wiki-data').map(key => [key, 'b'.repeat(40)]));
    await fs.writeFile(path.join(own, 'lock.example.json'), JSON.stringify({repos: upstream, inputs}));
    const cli = fileURLToPath(new URL('../bin/release-lock.mjs', import.meta.url));
    const lock = path.join(own, 'lock.json');
    const args = Object.entries(inputs).flatMap(([key, file]) => ['--input', key + '=' + file]);
    const run = (...extra) => spawnSync(process.execPath, [cli, '--wiki-data', data, ...args, ...extra], {encoding: 'utf8'});
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    const proposed = validateLock(JSON.parse(dry.stdout));
    assert.deepEqual(proposed.versions, sampleVersions);
    assert.equal(proposed.inputs['asset-map'], hash('fixture data'));
    assert(!dry.stdout.includes(sample));
    await assert.rejects(fs.stat(lock), {code: 'ENOENT'});
    const applied = run('--write');
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(await fs.readFile(lock, 'utf8')), proposed);
    assert.notEqual(run('--write').status, 0);
    assert.notEqual(run('--input', 'asset-map=' + sample).status, 0);
    assert.deepEqual(lockedHistory(proposed), [upstream.game]);
    const withHistory = validateLock({...proposed, history: ['a'.repeat(40), upstream.game]});
    assert.deepEqual(lockedHistory(withHistory), ['a'.repeat(40), upstream.game]);
    assert.throws(() => validateLock({...proposed, history: ['master', upstream.game]}), /locked game history/);
    assert.throws(() => validateLock({...proposed, history: ['a'.repeat(40)]}), /locked game history/);
});
