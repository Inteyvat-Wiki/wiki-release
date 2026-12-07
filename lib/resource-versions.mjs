import assert from 'node:assert/strict';
import path from 'node:path';
import versions from '../ops/sandbox/input-versions.cjs';
import {command} from './io.mjs';
import {hash, hashFile, readJson, validateResourceVersions} from './model.mjs';

const {studioFiles, studioProductVersion, readInstalledClientVersion, readInstalledStudioVersion} = versions;
const checkedStudioFiles = [...studioFiles, 'bin/AnimeStudio.CLI.runtimeconfig.json'];

export async function inspectReleaseResources(inputs, archiveTool = process.platform === 'win32' ? 'tar.exe' : 'bsdtar') {
    const manifest = await readJson(inputs['client-assets-manifest']);
    const archive = path.resolve(inputs['animestudio-archive']);
    const entries = (await command(archiveTool, ['-tf', archive], {capture: true, label: 'List AnimeStudio archive'}))
        .stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
    const launchers = entries.filter(entry => entry === studioFiles[0] || entry.endsWith('/' + studioFiles[0]));
    assert(launchers.length === 1, 'Expected a single AnimeStudio installation in the archive');
    const prefix = launchers[0].slice(0, -studioFiles[0].length);
    assert(/^(?:\.\/)?(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*$/.test(prefix), 'Unsafe AnimeStudio archive path');
    const files = {}, labels = [];
    for (const name of checkedStudioFiles) {
        const member = prefix + name;
        assert(entries.filter(entry => entry === member).length === 1, 'Missing or duplicate AnimeStudio archive member: ' + name);
        const {stdout} = await command(archiveTool, ['-xOf', archive, member], {capture: true, label: 'Read AnimeStudio archive member: ' + name});
        assert(stdout.length > 0, 'Empty AnimeStudio archive member: ' + name);
        files[name] = hash(stdout);
        if (studioFiles.includes(name)) labels.push(studioProductVersion(stdout));
    }
    assert(labels.every(label => label === labels[0]), 'Archived AnimeStudio binaries disagree on their ProductVersion');
    const observed = validateResourceVersions({animeStudio: labels[0], client: manifest.version});
    return {versions: observed, studioFiles: files};
}

export async function verifyInstalledResources(resources, locked) {
    const observed = validateResourceVersions({
        animeStudio: readInstalledStudioVersion(resources.studio), client: readInstalledClientVersion(resources.root),
    });
    assert.deepEqual(observed, locked.versions, 'Installed resource versions differ from the release lock');
    for (const file of checkedStudioFiles) {
        assert.equal(await hashFile(path.join(resources.studio, file)), locked.studioFiles[file], 'Installed AnimeStudio file differs from the locked archive: ' + file);
    }
    return observed;
}
