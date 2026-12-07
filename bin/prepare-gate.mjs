import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../lib/model.mjs';

// Called only on an ephemeral GitHub-hosted verifier. Never print key material.
const [mode] = process.argv.slice(2);
assert(['verify','authorize'].includes(mode));
const config = JSON.parse(process.env.GATE_CONFIG);
assert(config.schema === 1);
const gateAppId = Number(process.env.GATE_APP_ID);
assert(/^[1-9][0-9]{0,14}$/.test(process.env.GATE_APP_ID ?? '') && Number.isSafeInteger(gateAppId), 'Missing numeric gate GitHub App ID');
assert(config.gateAppId === undefined || config.gateAppId === gateAppId, 'Gate GitHub App IDs differ');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-gate-'));
async function key(name) {
    const value = process.env[name];
    assert(typeof value === 'string' && value, 'Missing key: ' + name);
    const file = path.join(root, name + '.pem');
    await fs.writeFile(file, value, { mode: 0o600, flag: 'wx' });
    return file;
}
const result = {
    ...config, gateAppId, stateDir: root,
    githubAuthMode: 'actions',
    keys: { exportPublic: await key('EXPORT_PUBLIC_KEY'), previewPublic: await key('PREVIEW_PUBLIC_KEY'),
        ...(mode === 'authorize' ? { promotionPrivate: await key('PROMOTION_PRIVATE_KEY') } : {}) },
};
const file = path.join(root, 'verifier.json');
await writeJson(file, result);
console.log(file);
