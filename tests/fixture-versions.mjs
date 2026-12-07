import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import versions from '../ops/sandbox/input-versions.cjs';

export const sampleVersions = {client: '7.2.0', animeStudio: '1.1.0+abcd1234'};
const padding = n => Buffer.alloc((4 - n % 4) % 4);
function block(key, value, type, children = []) {
    const head = Buffer.alloc(6), name = Buffer.from(key + '\0', 'utf16le');
    head.writeUInt16LE(type ? value.length / 2 : value.length, 2); head.writeUInt16LE(type, 4);
    const encoded = Buffer.concat([head, name, padding(head.length + name.length), value, padding(value.length), ...children]);
    encoded.writeUInt16LE(encoded.length, 0);
    return encoded;
}
export function peFixture(version = sampleVersions.animeStudio) {
    const pe = Buffer.alloc(128);
    pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.writeUInt32LE(0x4550, 64);
    const fixed = Buffer.alloc(52); fixed.writeUInt32LE(0xfeef04bd);
    return Buffer.concat([pe, block('VS_VERSION_INFO', fixed, 0, [
        block('StringFileInfo', Buffer.alloc(0), 1, [
            block('040904b0', Buffer.alloc(0), 1, [block('ProductVersion', Buffer.from(version + '\0', 'utf16le'), 1)]),
        ]),
    ])]);
}
export async function fixtureResources(root) {
    const studio = path.join(root, 'studio'), client = path.join(root, 'game'), resourceRoot = path.join(client, 'YuanShen_Data');
    const archive = path.join(root, 'studio.tar'), manifest = path.join(root, 'client.json'), map = path.join(root, 'asset=file.map');
    await fs.mkdir(path.join(studio, 'bin'), {recursive: true});
    await fs.mkdir(resourceRoot, {recursive: true});
    const runtime = 'bin/AnimeStudio.CLI.runtimeconfig.json';
    for (const name of versions.studioFiles) await fs.writeFile(path.join(studio, name), peFixture());
    await fs.writeFile(path.join(studio, runtime), '{"runtimeOptions":{"tfm":"net10.0"}}');
    const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
    const packed = spawnSync(tar, ['-cf', archive, '-C', studio, ...versions.studioFiles, runtime], {encoding: 'utf8'});
    assert.equal(packed.status, 0, packed.stderr);
    await fs.writeFile(path.join(client, 'config.ini'), 'game_version=7.2.0\n');
    await fs.writeFile(manifest, JSON.stringify({version: sampleVersions.client}));
    await fs.writeFile(map, 'fixture data');
    return {studio, client, resourceRoot, tar, inputs: {'asset-map': map, 'animestudio-archive': archive, 'client-assets-manifest': manifest}};
}
