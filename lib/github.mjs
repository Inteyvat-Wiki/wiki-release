import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildEnvironment, command, credential, download } from './io.mjs';
import { candidateId, canonical, hash, hashFile, ownRepos, payloadFiles, positive, repo, repos, sha, validateCandidate } from './model.mjs';

async function json(response) {
    const raw = await response.text();
    assert(Buffer.byteLength(raw) <= 16 * 1024 * 1024, 'GitHub response too large');
    return JSON.parse(raw);
}
export function github(envName) {
    const token = credential(envName);
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'inteyvat-wiki-release' };
    return async (route, { method = 'GET', body, binary = false, absent = false, upload = false } = {}) => {
        assert(route.startsWith('/repos/') && !route.includes('\\'), 'Invalid GitHub API route');
        const url = (upload ? 'https://uploads.github.com' : 'https://api.github.com') + route;
        const response = await fetch(url, { method, headers: { ...headers,
            ...(binary ? { Accept: 'application/octet-stream' } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: binary && method === 'GET' ? 'follow' : 'error',
            signal: AbortSignal.timeout(binary ? 15 * 60_000 : 30_000) });
        if (response.status === 404 && absent) return undefined;
        assert(response.ok, 'GitHub ' + method + ' failed: HTTP ' + response.status);
        return binary ? response : response.status === 204 ? undefined : json(response);
    };
}
export async function currentPR(api, candidate, { merged = false } = {}) {
    const pr = await api('/repos/' + repos['wiki-data'] + '/pulls/' + candidate.pr);
    assert(pr.head?.sha === candidate.head && pr.base?.ref === 'main'
        && pr.head?.repo?.full_name?.toLowerCase() === repos['wiki-data'].toLowerCase()
        && pr.base?.repo?.full_name?.toLowerCase() === repos['wiki-data'].toLowerCase(), 'Release PR no longer matches the candidate');
    const file = await api('/repos/' + repos['wiki-data'] + '/contents/release/lock.json?ref=' + candidate.head);
    assert(file.encoding === 'base64' && positive(file.size) && file.size <= 1024 * 1024, 'Invalid authoritative PR lock');
    assert.deepEqual(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')), candidate.lock,
        'Candidate does not match the signed PR lock');
    if (merged) {
        assert(pr.merged && sha(pr.merge_commit_sha, 40), 'Release PR not merged');
        const main = await api('/repos/' + repos['wiki-data'] + '/git/ref/heads/main');
        assert.equal(main.object?.sha, pr.merge_commit_sha, 'Refuse to promote a superseded release merge');
        const merge = await api('/repos/' + repos['wiki-data'] + '/git/commits/' + pr.merge_commit_sha);
        assert(merge.parents?.length === 2 && merge.parents[0]?.sha === candidate.base
            && merge.parents[1]?.sha === candidate.head, 'Require a GitHub merge commit of the exact verified base and head');
        const head = await api('/repos/' + repos['wiki-data'] + '/git/commits/' + candidate.head);
        assert.equal(merge.tree?.sha, head.tree?.sha, 'Merged tree differs from the verified tree');
    } else {
        const main = await api('/repos/' + repos['wiki-data'] + '/git/ref/heads/main');
        assert(pr.state === 'open' && pr.base.sha === candidate.base && main.object?.sha === candidate.base,
            'Preview must target the current protected base');
    }
    return pr;
}
export function assertBuildRun(run, trust, runId) {
    assert(run.id === runId && run.status === 'completed' && run.conclusion === 'success'
        && run.event === 'workflow_dispatch' && run.head_branch === 'main' && run.head_sha === trust.workflowSha
        && [trust.workflow, trust.workflow + '@main', trust.workflow + '@refs/heads/main'].includes(run.path),
    'Candidate is not from the approved successful build run');
}
export async function verifyCandidate(config, candidateFile, bundleFile, candidate, work) {
    validateCandidate(candidate);
    const trust = config.trust;
    assert(repo(trust.builderRepo) && sha(trust.workflowSha, 40) &&
        /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(trust.workflow), 'Invalid trusted GitHub builder');
    assert.equal(candidate.artifact.repository.toLowerCase(), trust.builderRepo.toLowerCase(), 'Unexpected artifact repository');
    const run = await github(config.githubReadEnv)('/repos/' + trust.builderRepo + '/actions/runs/' + candidate.artifact.runId);
    assertBuildRun(run, trust, candidate.artifact.runId);
    await command('gh', ['attestation', 'verify', candidateFile, '--bundle', bundleFile, '--repo', trust.builderRepo,
        '--source-ref', 'refs/heads/main', '--signer-workflow', trust.builderRepo + '/' + trust.workflow,
        '--signer-digest', trust.workflowSha, '--deny-self-hosted-runners'],
    { env: buildEnvironment({ GH_TOKEN: credential(config.githubReadEnv) }), label: 'GitHub candidate attestation' });
    await verifySourceCommits(trust, candidate.head, candidate.lock, candidate.commits, work);
}
export async function verifySourceCommits(trust, head, lock, commits, work) {
    assert(typeof trust.gpgHome === 'string' && path.isAbsolute(trust.gpgHome), 'A private GPG trust directory is required');
    const git = await fs.mkdtemp(path.join(work, 'commit-proof-'));
    const env = buildEnvironment({ GNUPGHOME: trust.gpgHome });
    await command('git', ['init', '--quiet', '--object-format=sha1'], { cwd: git, env });
    for (const key of ownRepos) {
        const expected = key === 'wiki-data' ? head : lock.repos[key];
        const object = Buffer.from(commits[key], 'base64');
        const written = await command('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], { cwd: git, env, capture: true, input: object });
        assert.equal(written.stdout.toString().trim(), expected, 'Commit evidence digest mismatch: ' + key);
        const checked = await command('git', ['-c', 'gpg.format=openpgp', 'verify-commit', '--raw', expected], { cwd: git, env, capture: true });
        const lines = [...checked.stderr.matchAll(/^\[GNUPG:\] VALIDSIG ([^\r\n]+)$/gm)];
        const allowed = trust.gitFingerprints?.[key];
        assert(Array.isArray(allowed) && allowed.length && allowed.every(k => /^[A-F0-9]{40,64}$/.test(k)), 'Missing pinned GPG fingerprints for ' + key);
        assert(lines.length === 1 && [lines[0][1].split(' ')[0], lines[0][1].split(' ').at(-1)].some(f => allowed.includes(f)),
            'Unauthorized commit signer: ' + key);
    }
}
export async function artifact(api, candidate, directory, filenames) {
    const meta = candidate.artifact, base = '/repos/' + meta.repository + '/actions/artifacts/' + meta.id;
    const verified = await api(base);
    assert(!verified.expired && verified.digest === 'sha256:' + meta.sha256 &&
        verified.workflow_run?.id === meta.runId, 'Artifact is expired or its run/digest differs');
    await fs.mkdir(directory);
    const zip = path.join(directory, 'artifact.zip');
    await download(await api(base + '/zip', { binary: true }), zip);
    assert.equal(await hashFile(zip), meta.sha256, 'Actions archive hash mismatch');
    // GNU tar on Linux cannot read GitHub's ZIP archives.
    const archiveTool = process.platform === 'win32' ? 'tar.exe' : 'bsdtar';
    const listing = await command(archiveTool, ['-tf', zip], { capture: true, label: 'List Actions artifact' });
    const found = listing.stdout.toString('utf8').split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(found, [...payloadFiles].sort(), 'Unexpected Actions archive paths');
    for (const name of filenames) {
        assert(payloadFiles.includes(name));
        const file = path.join(directory, name);
        await command(archiveTool, ['-xOf', zip, name], { output: file, label: 'Read verified artifact member' });
        assert.equal(await hashFile(file), candidate.files[name], 'Payload hash mismatch: ' + name);
    }
    await fs.unlink(zip);
}
export function evidenceStore(api, repository, candidate) {
    assert(repo(repository), 'Invalid receipts repository');
    const tag = 'candidate-' + candidateId(candidate);
    const base = '/repos/' + repository + '/releases';
    const lookup = () => api(base + '/tags/' + tag, { absent: true });
    return {
        async get(name) {
            assert(/^(ready|receipt|promotion)\.json$/.test(name));
            const release = await lookup();
            if (!release) return;
            assert(positive(release.id));
            const assets = await api(base + '/' + release.id + '/assets');
            const found = assets.find(a => a.name === name);
            if (!found) return;
            assert(positive(found.id) && positive(found.size) && found.size <= 8 * 1024 * 1024, 'Invalid receipt asset');
            return json(await api(base + '/assets/' + found.id, { binary: true }));
        },
        async put(name, value) {
            assert(/^(ready|receipt|promotion)\.json$/.test(name));
            const release = await lookup() || await api(base, { method: 'POST',
                body: { tag_name: tag, name: tag, prerelease: true, draft: false } });
            assert(positive(release.id));
            const assets = await api(base + '/' + release.id + '/assets');
            const existing = assets.find(a => a.name === name);
            if (existing) {
                assert(positive(existing.id) && positive(existing.size) && existing.size <= 8 * 1024 * 1024, 'Invalid existing asset');
                assert.deepEqual(await json(await api(base + '/assets/' + existing.id, { binary: true })), value, 'Refuse to replace an existing receipt');
                return existing.id;
            }
            const result = await api(base + '/' + release.id + '/assets?name=' + name, { method: 'POST', body: value, upload: true });
            assert(result.name === name && positive(result.id), 'GitHub did not confirm evidence upload');
            return result.id;
        },
    };
}
export async function dispatchVerification(api, config, candidate, receipt) {
    assert(/^[A-Za-z0-9_.-]+\.ya?ml$/.test(config.verifyWorkflow), 'Invalid verification workflow');
    const digest = hash(canonical(receipt));
    await api('/repos/' + repos['wiki-data'] + '/actions/workflows/' + config.verifyWorkflow + '/dispatches', {
        method: 'POST', body: { ref: 'main', inputs: { receipt_sha256: digest, build_run_id: String(candidate.artifact.runId) } },
    });
}
