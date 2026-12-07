import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {inspectReleaseResources, verifyInstalledResources} from '../lib/resource-versions.mjs';
import versions from '../ops/sandbox/input-versions.cjs';
import {fixtureResources, peFixture, sampleVersions} from './fixture-versions.mjs';

test('client config and AnimeStudio PE values use the real version fields, rejecting labels without version evidence', () => {
    assert.equal(versions.clientVersion('[General]\r\ngame_version=7.2.0\r\n'), '7.2.0');
    assert.throws(() => versions.clientVersion('game_version=latest'), /game_version/);
    assert.throws(() => versions.clientVersion('game_version=7.2.0\ngame_version=7.1.0'), /one valid/);
    assert.equal(versions.studioProductVersion(peFixture()), sampleVersions.animeStudio);
    assert.throws(() => versions.studioProductVersion(Buffer.from('1.1.0')), /Windows AnimeStudio binary/);
    assert.throws(() => versions.studioProductVersion(peFixture('latest')), /Invalid AnimeStudio ProductVersion/);
});

test('locked version metadata and archive bytes are checked against the installed inputs', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-resource-version-test-'));
    t.after(() => fs.rm(root, {recursive: true, force: true}));
    const {studio, client, resourceRoot, tar, inputs} = await fixtureResources(root);
    const locked = await inspectReleaseResources(inputs, tar);
    assert.deepEqual(locked.versions, sampleVersions);
    assert.deepEqual(await verifyInstalledResources({studio, root: resourceRoot}, locked), sampleVersions);
    const config = path.join(client, 'config.ini');
    await fs.writeFile(config, 'game_version=7.1.0\n');
    await assert.rejects(verifyInstalledResources({studio, root: resourceRoot}, locked), /resource versions differ/);
    await fs.writeFile(config, 'game_version=7.2.0\n');
    await fs.writeFile(path.join(studio, 'bin/AnimeStudio.dll'), peFixture('1.1.0+other'));
    await assert.rejects(verifyInstalledResources({studio, root: resourceRoot}, locked), /disagree on their ProductVersion/);
    await fs.writeFile(path.join(studio, 'bin/AnimeStudio.dll'), Buffer.concat([peFixture(), Buffer.from('different bytes')]));
    await assert.rejects(verifyInstalledResources({studio, root: resourceRoot}, locked), /differs from the locked archive/);
});
