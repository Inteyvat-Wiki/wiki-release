import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readJson, repo } from './model.mjs';
import { buildEnvironment, command } from './io.mjs';
import { context } from './release.mjs';

export async function runContext(values, config, githubAuth) {
    if (!values.run) return context(values, config, githubAuth);
    assert(/^[1-9][0-9]{0,14}$/.test(values.run), 'Invalid Actions run id');
    assert(repo(config.trust?.builderRepo), 'Invalid trusted builder repository');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-candidate-'));
    try {
        await command('gh', ['run', 'download', values.run, '--repo', config.trust.builderRepo,
            '--name', 'candidate-evidence', '--dir', dir],
        { env: buildEnvironment({ GH_TOKEN: await githubAuth('reader') }), label: 'Download candidate evidence' });
        const candidate = path.join(dir, 'candidate.json'), attestation = path.join(dir, 'attestation.jsonl');
        assert.equal((await readJson(candidate)).artifact?.runId, Number(values.run), 'Manifest belongs to a different Actions run');
        return await context({ ...values, candidate, attestation }, config, githubAuth);
    } finally {
        // context() preserves a verified evidence copy under the controller state.
        if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('wiki-candidate-'))
            await fs.rm(dir, { recursive: true, force: true });
    }
}
