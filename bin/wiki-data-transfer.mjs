#!/usr/bin/env node
// A manual transport for isolated previews and offline handoffs, not a release gate.
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { credential } from '../lib/io.mjs';
import { sha } from '../lib/model.mjs';
import { openBundle, writeBundle } from '../lib/offline.mjs';
import { dataManifest, makeBundle, publishBundle, site } from '../lib/site.mjs';
import { validateExport } from '../lib/wiki-data.mjs';

const usage = `Usage:
  node bin/wiki-data-transfer.mjs pack --wiki-data CHECKOUT --data DIR --bundle NEW_FILE
  node bin/wiki-data-transfer.mjs upload --wiki-data CHECKOUT --data DIR --origin ORIGIN --base none|SHA256 --apply
  node bin/wiki-data-transfer.mjs upload-bundle --bundle FILE --expected SHA256 --origin ORIGIN --base none|SHA256 --apply
Upload credentials are read from WIKI_UPLOAD_TOKEN. Never use this manual command to bypass the production release gate.`;

async function main(action, args) {
    const shapes = {
        pack: ['wiki-data', 'data', 'bundle'],
        upload: ['wiki-data', 'data', 'origin', 'base', 'apply'],
        'upload-bundle': ['bundle', 'expected', 'origin', 'base', 'apply'],
    };
    if (!action || action === '--help') return console.log(usage);
    assert(Object.hasOwn(shapes, action), usage);
    const { values } = parseArgs({ args, options: Object.fromEntries(shapes[action].map(key => [key, { type: key === 'apply' ? 'boolean' : 'string' }])) });
    assert(shapes[action].every(key => values[key]), usage);
    let plan;
    try {
        if (action === 'upload-bundle') plan = await openBundle(values.bundle, values.expected);
        else {
            validateExport(values['wiki-data'], values.data);
            plan = makeBundle(values.data, await dataManifest(values.data));
        }
        if (action === 'pack') await writeBundle(path.resolve(values.bundle), plan);
        else {
            const baseline = values.base === 'none' ? null : values.base;
            assert(baseline === null || sha(baseline), 'Expected --base none or the active release SHA-256');
            await publishBundle(site(values.origin, credential('WIKI_UPLOAD_TOKEN')), plan, baseline);
        }
        console.log(JSON.stringify({ releaseId: plan.releaseId, files: plan.manifest.files.length, totalBytes: plan.manifest.totalBytes, bundleBytes: plan.size }));
    } finally { await plan?.close?.(); }
}

main(process.argv[2], process.argv.slice(3)).catch(error => { console.error(error.message); process.exitCode = 1; });
