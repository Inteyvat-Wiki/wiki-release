import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCoverage, candidateId, canonical, hash, hashFile, lockedHistory, ownRepos, packageFiles, payloadId,
    positive, provenancePath, readJson, repos, seal, sha, shape, unseal, validateCandidate, writeJson } from './model.mjs';
import { artifact, currentPR, dispatchVerification, evidenceStore, github, verifyCandidate } from './github.mjs';
import { buildEnvironment, command, credential, exactLock, poll } from './io.mjs';
import { checkStoredFiles, dataManifest, installed, site, upload, waitForData, waitForSearch } from './site.mjs';
import { inspectReleaseResources } from './resource-versions.mjs';

const releaseTool = fileURLToPath(new URL('./export-child.mjs', import.meta.url));
const defaults = { timeoutMs: 3 * 60 * 60_000, intervalMs: 5_000 };
const envFor = key => process.env[key];
const whenMissing = async fn => {
    try { return await fn(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
};
const location = (file, label) => {
    assert(typeof file === 'string' && path.isAbsolute(file), 'Expected absolute local path for ' + label);
    return path.normalize(file);
};
async function mkdir(dir) { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); return dir; }

export async function context(options, config, githubAuth) {
    for (const file of [options.candidate, options.attestation]) {
        const stat = await fs.lstat(file);
        assert(stat.isFile() && stat.size <= 8 * 1024 * 1024, 'Invalid candidate evidence file');
    }
    const raw = await fs.readFile(options.candidate), bundle = await fs.readFile(options.attestation, 'utf8');
    assert(raw.length <= 8 * 1024 * 1024 && Buffer.byteLength(bundle) <= 8 * 1024 * 1024, 'Candidate evidence exceeds its limit');
    const candidate = validateCandidate(JSON.parse(raw));
    const id = candidateId(candidate), state = location(config.stateDir, 'stateDir');
    const run = await mkdir(path.join(state, id));
    const snapshot = await fs.mkdtemp(path.join(run, 'evidence-'));
    const artifactFile = path.join(snapshot, 'candidate.json'), attestation = path.join(snapshot, 'attestation.jsonl');
    await fs.writeFile(artifactFile, raw, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(attestation, bundle, { flag: 'wx', mode: 0o600 });
    const reader = () => githubAuth('reader');
    const api = github(reader);
    await verifyCandidate(config, artifactFile, attestation, candidate, run, reader);
    return {
        config, candidate, id, state, run, api, options, githubAuth,
        candidateSha256: hash(raw), candidateBytes: raw.toString('base64'), attestation: bundle,
        readEvidence: evidenceStore(api, config.receiptsRepository, candidate),
    };
}
const writer = c => evidenceStore(github(() => c.githubAuth('receiptsWriter')), c.config.receiptsRepository, c.candidate);
const timing = c => {
    const opts = { ...defaults, ...c.config.poll };
    assert(positive(opts.timeoutMs) && positive(opts.intervalMs) && opts.timeoutMs <= 24 * 60 * 60_000, 'Invalid polling bounds');
    return opts;
};
const previewSite = c => site(c.config.preview.adminOrigin, credential(c.config.preview.tokenEnv));
function validateReady(c, ready) {
    shape(ready, ['candidate', 'application', 'baseline', 'expiresAt'], 'preview readiness');
    assert(ready.candidate === c.id && ready.application === c.candidate.files['wiki-linux.tgz'] &&
        (ready.baseline === null || sha(ready.baseline)), 'Preview reserved for a different candidate or baseline');
    assert(positive(ready.expiresAt) && ready.expiresAt > Date.now(), 'Preview reservation expired');
    return ready;
}
async function checkout(repository, commit, destination) {
    await command('git', ['clone', '--quiet', '--no-checkout', 'https://github.com/' + repository + '.git', destination]);
    await command('git', ['checkout', '--quiet', '--detach', commit], { cwd: destination });
    const actual = await command('git', ['rev-parse', 'HEAD'], { cwd: destination, capture: true });
    assert.equal(actual.stdout.toString().trim(), commit, 'Wrong source checked out');
}
async function checkExportInputs(c) {
    const settings = c.config.export;
    assert(settings && settings.inputs, 'Missing export host configuration');
    const game = location(settings.gameSource, 'gameSource');
    const full = await command('git', ['rev-parse', 'HEAD'], { cwd: game, capture: true });
    assert.equal(full.stdout.toString().trim(), c.candidate.lock.repos.game, 'Wrong game source commit');
    assert.equal((await command('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: game, capture: true })).stdout.length, 0,
        'Game source checkout is dirty');
    assert.equal((await command('git', ['rev-parse', '--is-shallow-repository'], { cwd: game, capture: true })).stdout.toString().trim(),
        'false', 'Release export requires the complete locked game history');
    for (const commit of lockedHistory(c.candidate.lock)) {
        await command('git', ['cat-file', '-e', commit + '^{commit}'], { cwd: game, capture: true, label: 'Locate locked history ' + commit });
    }
    shape(settings.inputs, Object.keys(c.candidate.lock.inputs), 'approved export input paths');
    for (const [key, expected] of Object.entries(c.candidate.lock.inputs)) {
        const file = location(settings.inputs[key], key);
        assert((await fs.lstat(file)).isFile(), 'Locked input must be a regular file: ' + key);
        assert.equal(await hashFile(file), expected, 'Locked input digest mismatch: ' + key);
    }
    const resources = await inspectReleaseResources(settings.inputs);
    assert.deepEqual(resources.versions, c.candidate.lock.versions, 'Client manifest or AnimeStudio archive version differs from the release lock');
    for (const name of ['animestudio-archive', 'client-assets-manifest']) {
        assert.equal(await hashFile(settings.inputs[name]), c.candidate.lock.inputs[name], 'Input changed while verifying version: ' + name);
    }
    return { game, resources };
}
async function verifyProvenance(c, proof, manifest) {
    const body = await unseal(proof, 'data-export', c.config.keys.exportPublic);
    shape(body, ['candidate', 'candidateSha256', 'candidateBytes', 'attestation', 'sources', 'payload', 'versions'], 'export provenance');
    assert(body.candidate === c.id && body.candidateSha256 === c.candidateSha256 &&
        body.candidateBytes === c.candidateBytes && body.attestation === c.attestation &&
        sha(body.payload) && (!manifest || body.payload === payloadId(manifest)), 'Export evidence does not bind this upload');
    assert.deepEqual(body.sources, c.candidate.commits, 'Uploaded Git evidence differs');
    assert.deepEqual(body.versions, c.candidate.lock.versions, 'Export resource versions differ from the release lock');
}
export async function exportCandidate(c) {
    return exactLock(c.run, 'export', async () => {
        await currentPR(c.api, c.candidate);
        const settings = c.config.export;
        const { game, resources } = await checkExportInputs(c);
        const {versions} = resources;
        console.log('Verified locked inputs: client ' + versions.client + ', AnimeStudio ' + versions.animeStudio);
        if (!c.options.apply) return { candidate: c.id, status: 'locked-inputs-verified', versions };
        const ready = validateReady(c, await unseal(await poll(() => c.readEvidence.get('ready.json'),
            { ...timing(c), label: 'preview reservation' }), 'preview-ready', c.config.keys.previewPublic));
        const exportRun = await mkdir(path.join(c.run, 'export-output'));
        const data = path.join(exportRun, 'data'), proofFile = path.join(data, provenancePath);
        const cachedProof = await whenMissing(() => readJson(proofFile));
        if (!cachedProof) {
            assert(!await whenMissing(() => fs.lstat(data)), 'Partial export exists; inspect and move it aside before retrying');
            const attempt = await fs.mkdtemp(path.join(exportRun, 'attempt-'));
            const packages = path.join(attempt, 'packages'), consumer = path.join(attempt, 'wiki-data');
            await artifact(c.api, c.candidate, packages, packageFiles);
            await checkout(repos['wiki-data'], c.candidate.head, consumer);
            const packageWork = await mkdir(path.join(attempt, 'install'));
            await command(process.execPath, [releaseTool, consumer, packages, location(settings.npmCli, 'npmCli'),
                location(settings.wikiDataConfig, 'wikiDataConfig'), data, game, packageWork, location(settings.inputs['asset-map'], 'asset-map'),
                c.candidate.lock.inputs['asset-map'], c.candidate.lock.repos.game, JSON.stringify(resources)],
            { cwd: consumer, env: buildEnvironment({ GENSHIN_HISTORY_REFS: lockedHistory(c.candidate.lock).join(',') }),
                timeout: timing(c).timeoutMs, label: 'Isolated full Wiki-data export' });
            const draft = await dataManifest(data);
            assert(!draft.files.some(f => f.path === provenancePath), 'Export tool may not supply deployment proof');
            const signed = await seal('data-export', { candidate: c.id, candidateSha256: c.candidateSha256,
                candidateBytes: c.candidateBytes, attestation: c.attestation, sources: c.candidate.commits,
                payload: payloadId(draft), versions }, c.config.keys.exportPrivate);
            await writeJson(proofFile, signed);
        }
        const manifest = await dataManifest(data);
        await verifyProvenance(c, await readJson(proofFile), manifest);
        validateReady(c, ready);
        await currentPR(c.api, c.candidate);
        await c.checkQueue?.();
        const releaseId = await upload(previewSite(c), data, manifest, ready.baseline);
        return { candidate: c.id, releaseId, versions };
    });
}
async function appFile(c) {
    const cached = path.join(c.run, 'wiki-linux.tgz');
    if (await whenMissing(() => fs.lstat(cached))) {
        assert.equal(await hashFile(cached), c.candidate.files['wiki-linux.tgz'], 'Cached application hash differs');
    } else {
        const attempt = await fs.mkdtemp(path.join(c.run, 'app-'));
        const directory = path.join(attempt, 'payload');
        await artifact(c.api, c.candidate, directory, ['wiki-linux.tgz']);
        await fs.link(path.join(directory, 'wiki-linux.tgz'), cached);
        await fs.unlink(path.join(directory, 'wiki-linux.tgz'));
        await fs.rmdir(directory);
        await fs.rmdir(attempt);
    }
    return cached;
}
// Hooks are installed by the operator, never supplied by the candidate or receipts.
async function hook(c, name, extra) {
    const commandSpec = c.config.hooks?.[name];
    assert(Array.isArray(commandSpec) && commandSpec.length && commandSpec.every(v => typeof v === 'string'), 'Missing trusted hook: ' + name);
    const executable = location(commandSpec[0], name);
    await command(executable, [...commandSpec.slice(1), ...extra], { env: buildEnvironment(), label: name,
        timeout: timing(c).timeoutMs });
}
export async function previewCandidate(c) {
    assert(c.options.apply, 'preview requires --apply');
    return exactLock(c.state, 'preview', async () => {
        await currentPR(c.api, c.candidate);
        await c.githubAuth('receiptsWriter');
        if (c.config.verifyWorkflow) await c.githubAuth('dispatcher');
        const localReceipt = path.join(c.run, 'receipt.json');
        const previous = await whenMissing(() => readJson(localReceipt));
        if (previous) return sendReceipt(c, previous);
        const api = previewSite(c);
        const localReady = path.join(c.run, 'ready.json');
        let envelope = await whenMissing(() => readJson(localReady));
        if (!envelope) {
            const app = await appFile(c);
            await hook(c, 'stagePreview', [c.id, app, c.candidate.files['wiki-linux.tgz']]);
            const status = await api('/api/admin/data');
            assert(status.schema === 1 && (status.releaseId === null || sha(status.releaseId)), 'Invalid preview upload status');
            envelope = await seal('preview-ready', { candidate: c.id, application: c.candidate.files['wiki-linux.tgz'],
                baseline: status.releaseId, expiresAt: Date.now() + timing(c).timeoutMs }, c.config.keys.previewPrivate);
            await writeJson(localReady, envelope);
        }
        const ready = validateReady(c, await unseal(envelope, 'preview-ready', c.config.keys.previewPublic));
        await writer(c).put('ready.json', envelope);
        // A replaced PR must not monopolize the only preview slot for hours.
        let nextCheck = 0;
        const releaseId = await waitForData(async route => {
            if (c.checkQueue && Date.now() >= nextCheck) {
                await c.checkQueue();
                nextCheck = Date.now() + 60_000;
            }
            return api(route);
        }, ready, timing(c));
        const released = await installed(location(c.config.preview.dataRoot, 'preview.dataRoot'), releaseId);
        await verifyProvenance(c, released.proof, released.manifest);
        let report, phase = 'index';
        try {
            await waitForSearch(api, releaseId, timing(c));
            phase = 'acceptance';
            const checks = await fs.mkdtemp(path.join(c.run, 'checks-'));
            const reportFile = path.join(checks, 'full.json');
            await hook(c, 'checkPreview', [c.config.preview.checkOrigin, reportFile]);
            report = await readJson(reportFile);
            assert.equal(report.origin, new URL(c.config.preview.checkOrigin).origin, 'Report ran against another site');
            assertCoverage(report);
            const actual = await api('/api/admin/data');
            assert.equal(actual.releaseId, releaseId, 'Preview changed during full checks');
            const check = await api('/api/admin/search');
            assert(check.current === releaseId && check.fresh === true && check.index?.release === releaseId, 'Index changed during full checks');
        } catch (error) {
            // Keep detailed errors local; the signed failure sent back contains only an allowlisted stage.
            console.error(error.message);
            await currentPR(c.api, c.candidate);
            const failure = await seal('preview-failure', { candidate: c.id, releaseId,
                candidateSha256: c.candidateSha256, phase, versions: c.candidate.lock.versions }, c.config.keys.previewPrivate);
            await writeJson(localReceipt, failure);
            return sendReceipt(c, failure);
        }
        await currentPR(c.api, c.candidate);
        await c.checkQueue?.();
        const receipt = await seal('preview-receipt', { candidate: c.id, releaseId,
            application: c.candidate.files['wiki-linux.tgz'], provenance: released.proof,
            // Include the original raw commit objects and the actual signed artifact evidence.
            sources: c.candidate.commits, candidateSha256: c.candidateSha256, attestation: c.attestation, versions: c.candidate.lock.versions,
            report: { phase: report.phase, failed: report.failed, failures: report.failures, stats: report.stats },
        }, c.config.keys.previewPrivate);
        await writeJson(localReceipt, receipt);
        return sendReceipt(c, receipt);
    });
}
async function sendReceipt(c, receipt) {
    const failed = receipt.kind === 'preview-failure';
    if (failed) await verifyFailure(c, receipt);
    else await verifyReceipt(c, receipt);
    const asset = await writer(c).put('receipt.json', receipt);
    if (c.config.verifyWorkflow) await dispatchVerification(github(() => c.githubAuth('dispatcher')), c.config, c.candidate, receipt);
    if (failed) throw new Error('Preview failed in ' + receipt.body.phase + '; signed failure uploaded');
    return { candidate: c.id, releaseId: receipt.body.releaseId, versions: receipt.body.versions, receiptAsset: asset,
        buildRunId: c.candidate.artifact.runId, receiptSha256: hash(canonical(receipt)) };
}
async function verifyFailure(c, receipt) {
    const body = await unseal(receipt, 'preview-failure', c.config.keys.previewPublic);
    shape(body, ['candidate', 'releaseId', 'candidateSha256', 'phase', 'versions'], 'preview failure');
    assert(body.candidate === c.id && body.candidateSha256 === c.candidateSha256 &&
        sha(body.releaseId) && ['index','acceptance'].includes(body.phase), 'Failure belongs to another candidate');
    assert.deepEqual(body.versions, c.candidate.lock.versions, 'Preview failure has different resource versions');
    return body;
}
export async function verifyReceipt(c, receipt) {
    const body = await unseal(receipt, 'preview-receipt', c.config.keys.previewPublic);
    shape(body, ['candidate', 'releaseId', 'application', 'provenance', 'sources', 'candidateSha256', 'attestation', 'report', 'versions'], 'preview receipt');
    assert(body.candidate === c.id && sha(body.releaseId) && body.application === c.candidate.files['wiki-linux.tgz'] &&
        body.candidateSha256 === c.candidateSha256 && body.attestation === c.attestation, 'Receipt belongs to another verified build');
    assert.deepEqual(body.sources, c.candidate.commits, 'Git evidence was changed');
    assert.deepEqual(body.versions, c.candidate.lock.versions, 'Preview resource versions differ from the release lock');
    await verifyProvenance(c, body.provenance);
    assertCoverage(body.report);
    return body;
}
export async function checkGitHub(c) {
    await currentPR(c.api, c.candidate);
    const receipt = await c.readEvidence.get('receipt.json');
    const failed = receipt?.kind === 'preview-failure';
    const body = failed ? await verifyFailure(c, receipt) : await verifyReceipt(c, receipt);
    const digest = hash(canonical(receipt));
    if (c.options.digest) assert.equal(digest, c.options.digest, 'Dispatched receipt digest differs');
    if (c.options.apply) {
        assert(c.options.digest, 'A pinned receipt digest is required');
        await github(() => c.githubAuth('checker'))('/repos/' + repos['wiki-data'] + '/check-runs', { method: 'POST', body: {
            name: 'release/full-verification', head_sha: c.candidate.head, status: 'completed', conclusion: failed ? 'failure' : 'success',
            details_url: 'https://github.com/' + c.candidate.artifact.repository + '/actions/runs/' + c.candidate.artifact.runId,
            external_id: c.id + ':' + digest, output: { title: failed ? 'Preview failed' : 'Preview and release provenance verified',
                summary: 'Client: ' + body.versions.client + '\n\nAnimeStudio: ' + body.versions.animeStudio +
                    '\n\nRelease ID: ' + body.releaseId + (failed ? '\nStage: ' + body.phase : '') },
        } });
    }
    if (failed) throw new Error('The signed preview reported failure in ' + body.phase);
    return { candidate: c.id, pr: c.candidate.pr, head: c.candidate.head, releaseId: body.releaseId, versions: body.versions, receiptSha256: digest };
}
export async function authorize(c) {
    assert(c.options.apply, 'authorize requires --apply');
    const pr = await currentPR(c.api, c.candidate, { merged: true });
    const receipt = await c.readEvidence.get('receipt.json');
    const rec = await verifyReceipt(c, receipt);
    const checks = await c.api('/repos/' + repos['wiki-data'] + '/commits/' + c.candidate.head + '/check-runs?check_name=release%2Ffull-verification&filter=latest');
    assert(positive(c.config.gateAppId) && checks.check_runs?.some(run => run.app?.id === c.config.gateAppId &&
        run.head_sha === c.candidate.head && run.conclusion === 'success' && run.external_id === c.id + ':' + hash(canonical(receipt))),
    'Missing successful independent release check for these exact bytes');
    for (const key of ownRepos.filter(k => k !== 'wiki-data')) {
        const compared = await c.api('/repos/' + repos[key] + '/compare/' + c.candidate.lock.repos[key] + '...main');
        assert(['ahead', 'identical'].includes(compared.status) && compared.behind_by === 0, 'Locked commit has not entered protected main: ' + key);
    }
    const stored = path.join(c.run, 'promotion.json');
    const envelope = await whenMissing(() => readJson(stored)) || await seal('production-promotion', {
        candidate: c.id, releaseId: rec.releaseId, application: rec.application, merge: pr.merge_commit_sha,
        receipt: hash(canonical(receipt)), versions: rec.versions, expiresAt: Date.now() + 48 * 60 * 60_000,
    }, c.config.keys.promotionPrivate);
    if (!await whenMissing(() => fs.lstat(stored))) await writeJson(stored, envelope);
    await writer(c).put('promotion.json', envelope);
    return envelope.body;
}
export async function promote(c) {
    assert(c.options.apply, 'promote requires --apply');
    return exactLock(c.state, 'production', async () => {
        const signedTicket = await poll(() => c.readEvidence.get('promotion.json'), { ...timing(c), label: 'signed promotion' });
        const pr = await currentPR(c.api, c.candidate, { merged: true });
        const receipt = await c.readEvidence.get('receipt.json');
        const rec = await verifyReceipt(c, receipt);
        const ticket = await unseal(signedTicket, 'production-promotion', c.config.keys.promotionPublic);
        shape(ticket, ['candidate', 'releaseId', 'application', 'merge', 'receipt', 'versions', 'expiresAt'], 'promotion ticket');
        assert.deepEqual(ticket.versions, rec.versions, 'Promotion resource versions differ from the verified preview');
        assert(ticket.candidate === c.id && ticket.releaseId === rec.releaseId && ticket.application === rec.application &&
            ticket.merge === pr.merge_commit_sha && ticket.receipt === hash(canonical(receipt)) &&
            positive(ticket.expiresAt) && ticket.expiresAt > Date.now(), 'Invalid promotion authorization');
        const release = await installed(location(c.config.preview.dataRoot, 'preview.dataRoot'), rec.releaseId);
        await verifyProvenance(c, release.proof, release.manifest);
        await checkStoredFiles(release);
        const app = await appFile(c);
        const args = [c.id, app, release.dir, rec.releaseId, rec.application];
        await hook(c, 'stageProduction', args);
        await hook(c, 'checkProduction', args);
        // Staging and indexing can take minutes. A newer merge or an expired
        // ticket must not cause a traffic switch even after successful staging.
        await currentPR(c.api, c.candidate, { merged: true });
        await c.checkQueue?.();
        assert(ticket.expiresAt > Date.now(), 'Promotion expired before switching traffic');
        await hook(c, 'switchProduction', args);
        return { candidate: c.id, releaseId: rec.releaseId, application: rec.application, versions: rec.versions };
    });
}
