'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const studioFiles = ['AnimeStudio.CLI.exe', 'bin/AnimeStudio.CLI.dll', 'bin/AnimeStudio.dll'];
const validClientVersion = value => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value) && !/\s/.test(value);
const validStudioVersion = value => typeof value === 'string' && value.length <= 128 && !/\s/.test(value)
    && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.test(value);
const align = offset => (offset + 3) & ~3;
const rootKey = Buffer.from('VS_VERSION_INFO\0', 'utf16le');

function smallFile(file, max) {
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && stat.size <= max, 'Expected a regular version metadata file');
    return fs.readFileSync(file);
}

function clientVersion(config) {
    const values = [...config.matchAll(/^[ \t]*game_version[ \t]*=[ \t]*([^\r\n;#]+)[^\r\n]*$/gim)].map(row => row[1].trim());
    assert(values.length === 1 && validClientVersion(values[0]), 'Client config.ini must declare one valid game_version');
    return values[0];
}

function readClientVersion(file) {
    return clientVersion(smallFile(file, 64 * 1024).toString('utf8'));
}

function readInstalledClientVersion(resourceRoot) {
    let dir = fs.realpathSync(resourceRoot);
    for (;;) {
        const file = path.join(dir, 'config.ini');
        if (fs.lstatSync(file, {throwIfNoEntry: false})) return readClientVersion(file);
        const parent = path.dirname(dir);
        assert(parent !== dir, 'Could not find the client config.ini above the configured resource root');
        dir = parent;
    }
}

// Read VS_VERSION_INFO from a Windows binary without running it or using PowerShell.
// Bounds and the VS_FIXEDFILEINFO signature distinguish real version blocks from strings.
function studioProductVersion(data) {
    assert(Buffer.isBuffer(data) && data.length >= 64 && data.length <= 16 * 1024 ** 2 && data.toString('ascii', 0, 2) === 'MZ',
        'Expected a Windows AnimeStudio binary');
    const pe = data.readUInt32LE(60);
    assert(pe >= 64 && pe <= data.length - 4 && data.readUInt32LE(pe) === 0x4550, 'Invalid AnimeStudio PE header');
    const versions = new Set();
    function block(at, limit) {
        assert(at + 6 <= limit, 'Invalid AnimeStudio version block');
        const end = at + data.readUInt16LE(at), length = data.readUInt16LE(at + 2), type = data.readUInt16LE(at + 4);
        assert(end <= limit && end >= at + 8 && type <= 1, 'Invalid AnimeStudio version block');
        let keyEnd = at + 6;
        while (keyEnd + 2 <= end && data.readUInt16LE(keyEnd) !== 0) keyEnd += 2;
        assert(keyEnd + 2 <= end, 'Unterminated AnimeStudio version key');
        const start = align(keyEnd + 2), valueEnd = start + length * (type === 1 ? 2 : 1);
        assert(valueEnd <= align(end) && (length === 0 || valueEnd <= end), 'Invalid AnimeStudio version value length');
        return {key: data.toString('utf16le', at + 6, keyEnd), end, start, valueEnd, type};
    }
    function* children(parent) {
        for (let pos = align(parent.valueEnd); pos + 6 <= parent.end;) {
            const current = block(pos, parent.end);
            yield current;
            pos = align(current.end);
        }
    }
    for (let key = data.indexOf(rootKey); key !== -1; key = data.indexOf(rootKey, key + 2)) {
        const at = key - 6, start = align(key + rootKey.length);
        if (at < pe || at % 4 || start + 52 > data.length || data.readUInt16LE(at + 2) !== 52
            || data.readUInt16LE(at + 4) !== 0 || data.readUInt32LE(start) !== 0xfeef04bd) continue;
        const root = block(at, data.length);
        for (const info of children(root)) if (info.key === 'StringFileInfo') {
            for (const table of children(info)) for (const field of children(table)) if (field.key === 'ProductVersion') {
                assert(field.type === 1, 'Invalid AnimeStudio ProductVersion');
                const value = data.toString('utf16le', field.start, field.valueEnd).replace(/\0+$/, '');
                assert(validStudioVersion(value), 'Invalid AnimeStudio ProductVersion');
                versions.add(value);
            }
        }
    }
    assert(versions.size === 1, 'Missing or ambiguous AnimeStudio ProductVersion');
    return [...versions][0];
}

function readInstalledStudioVersion(studio) {
    const versions = studioFiles.map(file => studioProductVersion(smallFile(path.join(studio, file), 16 * 1024 ** 2)));
    assert(versions.every(value => value === versions[0]), 'Installed AnimeStudio binaries disagree on their ProductVersion');
    return versions[0];
}

module.exports = {studioFiles, validClientVersion, validStudioVersion, clientVersion, readClientVersion,
    readInstalledClientVersion, studioProductVersion, readInstalledStudioVersion};
