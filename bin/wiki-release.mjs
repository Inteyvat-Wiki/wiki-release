#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { authorize, checkGitHub, context, exportCandidate, previewCandidate, promote } from '../lib/release.mjs';
import { readJson, repo, sha } from '../lib/model.mjs';
import { buildEnvironment, command } from '../lib/io.mjs';
import { createGitHubAuth } from '../lib/github-auth.mjs';

const [action, ...args] = process.argv.slice(2);
const commands = { export: exportCandidate, preview: previewCandidate, verify: checkGitHub, authorize, promote };
const usage = 'node bin/wiki-release.mjs export|preview|verify|authorize|promote --config FILE (--run ACTIONS_RUN_ID | --candidate FILE --attestation FILE) [--apply] [--digest SHA256]';
try {
    if (!action || ['--help', 'help', '-h'].includes(action)) console.log(usage);
    else {
        assert(Object.hasOwn(commands, action), 'Unknown command: ' + action);
        const { values } = parseArgs({ args, options: {
            config: { type: 'string' }, candidate: { type: 'string' }, attestation: { type: 'string' },
            apply: { type: 'boolean' }, digest: { type: 'string' }, run: { type: 'string' },
        } });
        assert(values.config && (values.run ? !values.candidate && !values.attestation : values.candidate && values.attestation), usage);
        assert(values.digest === undefined || (action === 'verify' && sha(values.digest)), 'Invalid receipt digest argument');
        if (['preview','authorize','promote'].includes(action)) assert(values.apply, 'This operation requires --apply');
        const config = await readJson(values.config);
        assert(config.schema === 1, 'Unknown deployment config schema');
        const githubAuth = createGitHubAuth(config);
        if (values.run) {
            assert(/^[1-9][0-9]{0,14}$/.test(values.run), 'Invalid Actions run id');
            assert(repo(config.trust?.builderRepo), 'Invalid trusted builder repository');
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-candidate-'));
            await command('gh', ['run', 'download', values.run, '--repo', config.trust.builderRepo, '--name', 'candidate-evidence', '--dir', dir],
                { env: buildEnvironment({ GH_TOKEN: await githubAuth('reader') }), label: 'Download candidate evidence' });
            values.candidate = path.join(dir, 'candidate.json');
            values.attestation = path.join(dir, 'attestation.jsonl');
            assert.equal((await readJson(values.candidate)).artifact?.runId, Number(values.run), 'Manifest belongs to a different Actions run');
        }
        console.log(JSON.stringify(await commands[action](await context(values, config, githubAuth))));
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
