import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discover, worker } from '../lib/worker.mjs';
import { promotionHook } from '../lib/promotion-hook.mjs';

const head = '1'.repeat(40), merge = 'a'.repeat(40), candidate = 'b'.repeat(64);
const trust = { builderRepo: 'Inteyvat-Wiki/wiki-release', workflow: '.github/workflows/candidate.yml', workflowSha: '2'.repeat(40) };
const config = { trust, gateAppId: 14 };
const run = { id: 567, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_branch: 'main',
    path: trust.workflow, head_sha: trust.workflowSha, created_at: '2026-01-01T00:00:00Z', display_title: 'Release wiki-data PR #37 @ ' + head };
const pr = { state: 'open', draft: false, head: { sha: head, repo: { full_name: 'Inteyvat-Wiki/wiki-data' } }, base: { ref: 'main' } };

test('only the current reviewed workflow and a live non-draft same-repository head can queue', async () => {
    const select = (build, pull, since = 0) => discover(async url => url.endsWith('/pulls/37') ? pull : { workflow_runs: [build] },
        config, 'preview', since);
    assert.deepEqual(await select(run, pr), { id: run.id, head, pr: 37 });
    assert.equal(await select(run, pr, Date.parse(run.created_at) + 1), undefined);
    assert.equal(await select({ ...run, head_sha: head }, pr), undefined);
    for (const stale of [{ draft: true }, { state: 'closed' }, { head: { ...pr.head, sha: merge } },
        { head: { ...pr.head, repo: { full_name: 'outsider/fork' } } }]) assert.equal(await select(run, { ...pr, ...stale }), undefined);
    await assert.rejects(select({ ...run, conclusion: 'failure' }, pr), /approved successful/);
    await assert.rejects(select({ ...run, display_title: 'wrong' }, pr), /title/);
});

test('promotion derives its build from the current main merge and trusted check, not the latest preview', async () => {
    const good = { app: { id: 14 }, conclusion: 'success', head_sha: head, external_id: candidate + ':' + 'c'.repeat(64),
        details_url: 'https://github.com/Inteyvat-Wiki/wiki-release/actions/runs/567' };
    const select = checks => discover(async url => {
        if (url.endsWith('/git/ref/heads/main')) return { object: { sha: merge } };
        if (url.endsWith('/git/commits/' + merge)) return { parents: [{}, { sha: head }] };
        if (url.includes('/commits/' + head + '/check-runs?')) return { check_runs: checks };
        assert(url.endsWith('/actions/runs/567'));
        return run;
    }, config, 'promote', 0);
    assert.deepEqual(await select([good]), { id: 567, head, candidate, merge, receipt: 'c'.repeat(64) });
    assert.equal(await select([{ ...good, app: { id: 4 } }]), undefined);
    await assert.rejects(select([good, good]), /Ambiguous/);
    await assert.rejects(select([{ ...good, details_url: 'https://evil.invalid/567' }]), /identity/);
});

test('restart, duplicate notification and failure never repeat a side effect automatically', async t => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-worker-'));
    t.after(() => fs.rm(state, { recursive: true, force: true }));
    const evidence = {};
    let calls = 0;
    const make = role => worker({ role, state, find: async () => ({ id: 567, head, candidate, merge, pr: 37, receipt: 'c'.repeat(64) }),
        load: async () => ({ id: candidate, candidate: { artifact: { runId: 567 }, head, pr: 37 },
            readEvidence: { get: async name => evidence[name] } }),
        execute: async () => { calls++; if (role === 'preview') throw Error('interrupted'); } });
    assert.equal(await make('promote')(), 'waiting-for-authorization');
    assert.equal(await make('export')(), 'waiting-for-preview');
    assert.equal(calls, 0);
    evidence['promotion.json'] = { body: { merge: head } };
    await assert.rejects(make('promote')(), /another merge/);
    evidence['promotion.json'].body.merge = merge;
    await assert.rejects(make('promote')(), /another merge or receipt/);
    evidence['promotion.json'].body.receipt = 'c'.repeat(64);
    evidence['ready.json'] = {};
    assert.equal(await make('promote')(), 'completed');
    assert.equal(await make('promote')(), 'done');
    assert.equal(await make('export')(), 'completed');
    await assert.rejects(make('preview')(), /interrupted/);
    assert.equal(await make('preview')(), 'needs-review');
    assert.equal(calls, 3);
});

test('candidate superseded while verifying evidence cannot execute or claim a new run', async t => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-worker-'));
    t.after(() => fs.rm(state, { recursive: true, force: true }));
    let id = 100;
    const tick = worker({ role: 'preview', state, find: async () => ({ id: id++, head, pr: 37 }),
        load: async runId => ({ id: candidate, candidate: { artifact: { runId }, head, pr: 37 } }),
        execute: async () => assert.fail('stale candidate executed') });
    await assert.rejects(tick(), /no longer the active candidate/);
    assert.deepEqual(await fs.readdir(path.join(state, 'automation', 'preview')), []);
});

test('GitHub notifications authenticate raw bytes, ignore irrelevant events and deduplicate before wake', async t => {
    const secret = 's'.repeat(40);
    let wakes = 0;
    const server = promotionHook(secret, () => wakes++);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const send = async (event, patch = {}, key = secret) => {
        const body = JSON.stringify({ action: 'completed', repository: { full_name: 'Inteyvat-Wiki/wiki-data' },
            workflow_run: { event: 'push', path: '.github/workflows/release-gate.yml', conclusion: 'success', head_branch: 'main', ...patch } });
        const signature = createHmac('sha256', key).update(body).digest('hex');
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/hooks/wiki-release', {
            method: 'POST', body, headers: { 'x-github-event': event, 'x-github-delivery': 'a'.repeat(36),
                'x-hub-signature-256': 'sha256=' + signature } });
        return response.status;
    };
    assert.equal(await send('workflow_run', {}, 'wrong'), 401);
    assert.equal(await send('push'), 204);
    assert.equal(await send('workflow_run', { conclusion: 'failure' }), 204);
    assert.equal(await send('workflow_run', { event: 'workflow_dispatch' }), 204);
    assert.equal(wakes, 0);
    assert.equal(await send('workflow_run'), 202);
    assert.equal(await send('workflow_run'), 204);
    assert.equal(wakes, 1);
});
