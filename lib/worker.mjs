import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertBuildRun } from './github.mjs';
import { exactLock } from './io.mjs';
import { positive, repos, sha, writeJson } from './model.mjs';

const data = '/repos/' + repos['wiki-data'];
export const roles = ['preview', 'export', 'promote'];

// The API list is only a hint. Before doing work, context() verifies the completed
// run, artifact attestation and pinned commits, and each role rechecks the PR.
export async function discover(api, config, role, since) {
    assert(roles.includes(role) && Number.isFinite(since), 'Missing worker role or activation time');
    const { trust } = config;
    assert(trust.builderRepo === 'Inteyvat-Wiki/wiki-release' && trust.workflow === '.github/workflows/candidate.yml'
        && sha(trust.workflowSha, 40), 'Invalid worker builder trust');
    const builder = '/repos/' + trust.builderRepo + '/actions';
    if (role === 'promote') {
        assert(positive(config.gateAppId), 'Expected numeric gateAppId on promotion host');
        const main = await api(data + '/git/ref/heads/main');
        assert(sha(main.object?.sha, 40), 'Invalid main ref');
        const merge = await api(data + '/git/commits/' + main.object.sha);
        if (merge.parents?.length !== 2) return;
        const head = merge.parents[1].sha;
        assert(sha(head, 40), 'Invalid merge parent');
        const checks = await api(data + '/commits/' + head + '/check-runs?check_name=release%2Ffull-verification&filter=latest');
        const matching = checks.check_runs.filter(row => row.app?.id === config.gateAppId &&
            row.head_sha === head && row.conclusion === 'success' && row.external_id !== 'non-release');
        if (!matching.length) return;
        assert(matching.length === 1, 'Ambiguous release check');
        const check = matching[0];
        const match = /^https:\/\/github\.com\/Inteyvat-Wiki\/wiki-release\/actions\/runs\/([1-9]\d{0,14})$/.exec(check.details_url);
        assert(match && /^[0-9a-f]{64}:[0-9a-f]{64}$/.test(check.external_id), 'Invalid release check identity');
        const id = Number(match[1]);
        const run = await api(builder + '/runs/' + id);
        if (!(Date.parse(run.created_at) >= since)) return;
        assertBuildRun(run, trust, id);
        const [candidate, receipt] = check.external_id.split(':');
        return { id, head, candidate, receipt, merge: main.object.sha };
    }
    // The preview slot is single-candidate. Never fall back to an older run
    // after the newest approved candidate closes, fails locally, or is superseded.
    const list = await api(builder + '/workflows/candidate.yml/runs?branch=main&event=workflow_dispatch&status=success&per_page=1');
    const run = list.workflow_runs[0];
    if (!run || !(Date.parse(run.created_at) >= since) || run.head_sha !== trust.workflowSha) return;
    assert(positive(run.id), 'Invalid candidate run');
    assertBuildRun(run, trust, run.id);
    const match = /^Release wiki-data PR #([1-9]\d{0,9}) @ ([0-9a-f]{40})$/.exec(run.display_title);
    assert(match, 'Unexpected candidate title');
    const pr = await api(data + '/pulls/' + match[1]);
    if (pr.state !== 'open' || pr.draft || pr.head?.sha !== match[2] || pr.base?.ref !== 'main'
        || pr.head.repo?.full_name?.toLowerCase() !== repos['wiki-data'].toLowerCase()) return;
    return { id: run.id, pr: Number(match[1]), head: match[2] };
}

async function exists(file) {
    try { await fs.lstat(file); return true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

export function worker({ role, state, find, load, execute }) {
    assert(roles.includes(role) && path.isAbsolute(state), 'Invalid worker configuration');
    let cached;
    return async () => {
        const job = await find();
        if (!job) return 'idle';
        assert(positive(job.id), 'Invalid run');
        const dir = path.join(state, 'automation', role);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        return exactLock(dir, 'claim', async () => {
            const marker = path.join(dir, String(job.id));
            if (await exists(marker + '.done')) return 'done';
            if (await exists(marker + '.attempt')) return 'needs-review';
            if (cached?.candidate.artifact.runId !== job.id) cached = await load(job.id);
            const c = cached;
            assert(c.candidate.artifact.runId === job.id && c.candidate.head === job.head &&
                (role === 'promote' ? c.id === job.candidate : c.candidate.pr === job.pr), 'Discovered run differs from signed candidate');
            if (role === 'promote') {
                // A merge push is not authorization. Wait without holding the production lock.
                const ticket = await c.readEvidence.get('promotion.json');
                if (!ticket) return 'waiting-for-authorization';
                assert(ticket.body?.merge === job.merge && ticket.body?.receipt === job.receipt,
                    'Promotion belongs to another merge or receipt');
            } else if (role === 'export') {
                if (await c.readEvidence.get('receipt.json')) return 'already-reviewed';
                if (!await c.readEvidence.get('ready.json')) return 'waiting-for-preview';
            }
            const checkQueue = async () => {
                const latest = await find();
                assert(latest?.id === job.id && latest.head === job.head && latest.merge === job.merge &&
                    latest.candidate === job.candidate && latest.receipt === job.receipt,
                    'Release is no longer the active candidate');
            };
            await checkQueue();
            // A crash between a side effect and its acknowledgement must not
            // automatically repeat a deployment. Continue explicitly with the CLI.
            await writeJson(marker + '.attempt', { role, run: job.id, candidate: c.id, started: Date.now() });
            console.log('Starting', role, 'run', job.id);
            await execute({ ...c, checkQueue });
            await writeJson(marker + '.done', { role, run: job.id, candidate: c.id, finished: Date.now() });
            return 'completed';
        });
    };
}
