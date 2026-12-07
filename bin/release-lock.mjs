#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {hashFile, readJson, shape, validateLock, writeJson} from '../lib/model.mjs';
import {inspectReleaseResources} from '../lib/resource-versions.mjs';

const usage = 'node bin/release-lock.mjs --wiki-data CHECKOUT --input NAME=FILE ... [--write]';
try {
    const {values} = parseArgs({options: {
        'wiki-data': {type: 'string'}, input: {type: 'string', multiple: true}, write: {type: 'boolean'}, help: {type: 'boolean'},
    }});
    if (values.help) console.log(usage);
    else {
        assert(values['wiki-data'] && values.input?.length, usage);
        const root = path.resolve(values['wiki-data']);
        assert.equal(await fs.realpath(root), root, 'Wiki-data checkout must be a real path');
        const folder = path.join(root, 'release');
        assert((await fs.lstat(folder)).isDirectory(), 'Expected a real wiki-data release directory');
        const file = path.join(folder, 'lock.json');
        const template = await readJson(path.join(folder, 'lock.example.json'));
        const chosen = Object.create(null);
        for (const pair of values.input) {
            const eq = pair.indexOf('=');
            const key = pair.slice(0, eq);
            assert(eq > 0 && Object.hasOwn(template.inputs, key) && !Object.hasOwn(chosen, key), 'Unknown or duplicate locked input');
            const name = path.resolve(pair.slice(eq + 1));
            assert((await fs.lstat(name)).isFile(), 'Expected a real file for ' + key);
            chosen[key] = name;
        }
        shape(chosen, Object.keys(template.inputs), 'release input files');
        const inputs = Object.fromEntries(await Promise.all(Object.entries(chosen).map(async ([key, file]) => [key, await hashFile(file)])));
        const {versions} = await inspectReleaseResources(chosen);
        for (const key of ['animestudio-archive', 'client-assets-manifest'])
            assert.equal(inputs[key], await hashFile(chosen[key]), 'Input changed while reading its version: ' + key);
        const lock = validateLock({repos: template.repos, versions, inputs, ...(template.history ? {history: template.history} : {})});
        // First creation only; updates are reviewed edits to the maintained lock.
        if (values.write) await writeJson(file, lock);
        console.log(JSON.stringify(lock, null, 2));
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
