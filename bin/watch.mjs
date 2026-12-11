#!/usr/bin/env node
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { createGitHubAuth } from '../lib/github-auth.mjs';
import { github } from '../lib/github.mjs';
import { credential } from '../lib/io.mjs';
import { readJson } from '../lib/model.mjs';
import { promotionHook } from '../lib/promotion-hook.mjs';
import { exportCandidate, previewCandidate, promote } from '../lib/release.mjs';
import { runContext } from '../lib/run-context.mjs';
import { discover, roles, worker } from '../lib/worker.mjs';

const usage = 'node bin/watch.mjs preview|export|promote --config FILE --since UTC_ISO --apply [--once | --listen PORT]';
async function main() {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        config: { type: 'string' }, since: { type: 'string' }, apply: { type: 'boolean' },
        once: { type: 'boolean' }, listen: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) return console.log(usage);
    const role = positionals[0], since = Date.parse(values.since);
    assert(positionals.length === 1 && roles.includes(role) && values.apply && values.config &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(values.since) && Number.isFinite(since), usage);
    const config = await readJson(values.config);
    assert(config.schema === 1 && config.githubAuthMode === undefined, 'Use a trusted local host config');
    if (role === 'preview') assert(config.verifyWorkflow === 'release-gate.yml' && config.githubApps?.dispatcher,
        'Automatic preview requires the wiki-data dispatcher');
    const auth = createGitHubAuth(config), api = github(() => auth('reader'));
    const tick = worker({ role, state: config.stateDir, find: () => discover(api, config, role, since),
        load: id => runContext({ run: String(id), apply: true }, config, auth),
        execute: { preview: previewCandidate, export: exportCandidate, promote }[role] });
    let pending = false, resolveWait, last;
    function wake() { pending = true; resolveWait?.(); }
    if (values.listen !== undefined) {
        const port = Number(values.listen);
        assert(role === 'promote' && !values.once && Number.isInteger(port) && port > 1023 && port <= 65535, usage);
        const server = promotionHook(credential('WIKI_RELEASE_WEBHOOK_SECRET'), wake);
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
        console.log('Promotion notification listener ready on loopback port', port);
    }
    do {
        pending = false;
        try {
            const status = await tick();
            if (status !== last) console.log(new Date().toISOString(), role, status);
            last = status;
            if (values.once && status === 'needs-review') process.exitCode = 1;
        } catch (error) {
            if (values.once) throw error;
            console.error(new Date().toISOString(), role, error.message);
        }
        if (!values.once && !pending) await new Promise(resolve => {
            const timer = setTimeout(resolve, 60_000);
            resolveWait = () => { clearTimeout(timer); resolve(); };
        });
        resolveWait = undefined;
    } while (!values.once);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
