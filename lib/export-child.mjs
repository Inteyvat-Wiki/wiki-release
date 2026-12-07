import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hashFile } from './model.mjs';
import { command } from './io.mjs';
import { validateExport } from './wiki-data.mjs';
import { verifyInstalledResources } from './resource-versions.mjs';

// Executed with a clean environment. The supervising CLI owns credentials and signing.
const [consumer, archives, npmCli, configFile, output, source, packageWork, assetMap, assetMapSha, sourceCommit, resourceEvidence] = process.argv.slice(2);
assert(consumer && archives && npmCli && configFile && output && source && packageWork && assetMap && assetMapSha && sourceCommit && resourceEvidence);
const lockedResources = JSON.parse(resourceEvidence);
process.env.npm_execpath = npmCli;
process.env.WIKI_DATA_OUTPUT = output;
process.env.WIKI_DATA_CONFIG = configFile;
const require = createRequire(path.join(consumer, 'package.json'));
const typed = require('./config/pipeline.cjs').loadConfig({ file: configFile, cwd: consumer });
assert.equal(path.resolve(typed.output.data), output, 'Wrong output directory');
assert.equal(await fs.realpath(typed.source.root), await fs.realpath(source), 'Export is not bound to the checked game source');
assert.equal(await fs.realpath(typed.resources.assetMap), await fs.realpath(assetMap), 'Export is not using the locked asset map');
assert.equal(await hashFile(assetMap), assetMapSha, 'Locked asset map changed before export');
await verifyInstalledResources(typed.resources, lockedResources);
assert(typed.query.backend === 'snapshot' && typed.query.prepare && !typed.query.snapshot,
    'Release export must prepare a snapshot from the locked game checkout');
const git = async args => (await command('git', args, { cwd: source, capture: true, label: 'Bind export history to the locked game source' })).stdout.toString().trim();
assert.equal(await git(['rev-parse', 'HEAD']), sourceCommit, 'Locked source changed before export');
assert(typed.source.historyRefs.includes(sourceCommit) && typed.source.historyRefs.every(commit => /^[a-f0-9]{40}$/.test(commit)),
    'Release history must use the locked full commits');
const packages = require('./scripts/local_packages.cjs');
const inputs = packages.loadArchives(archives);
const registry = await packages.startRegistry(inputs);
try {
    await packages.generateLock(consumer, registry, packageWork);
    await packages.npmInstall(consumer, registry, packageWork, { ci: true });
    packages.assertInstalled(consumer);
} finally { await registry.close(); }
const result = spawnSync(process.execPath, ['scripts/pipeline.cjs', 'export', 'all', '--config', configFile],
    { cwd: consumer, stdio: 'inherit', env: process.env });
assert.equal(result.status, 0, 'Wiki-data full export failed');
assert.equal(await git(['rev-parse', 'HEAD']), sourceCommit, 'Locked source changed during export');
assert.equal(await git(['status', '--porcelain', '--untracked-files=all']), '', 'Locked game source became dirty during export');
assert.equal(await hashFile(assetMap), assetMapSha, 'Locked asset map changed during export');
await verifyInstalledResources(typed.resources, lockedResources);
validateExport(consumer, output);
