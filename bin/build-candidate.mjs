import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { github, verifySourceCommits } from '../lib/github.mjs';
import { command } from '../lib/io.mjs';
import { hashFile, ownRepos, packageFiles, payloadFiles, positive, repos, sha, validateCandidate, validateLock, writeJson, readJson } from '../lib/model.mjs';

const [mode, ...args] = process.argv.slice(2);
export async function checkApplicationTree(directory) {
    const root = await fs.realpath(directory);
    async function visit(relative, ancestors = new Set()) {
        const source = path.join(root, relative), resolved = await fs.realpath(source), inside = path.relative(root, resolved);
        assert(inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside), 'Application link points outside .output');
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
            assert(!ancestors.has(resolved), 'Cycle in application dependency links');
            const stack = new Set(ancestors).add(resolved);
            for (const name of await fs.readdir(resolved)) {
                assert(/^[a-zA-Z0-9_.@-]+$/.test(name), 'Unsafe application archive entry: ' + name);
                await visit(path.join(relative, name), stack);
            }
        } else assert(stat.isFile(), 'Special file in application output');
    }
    await visit('');
}
async function build(prNumber, head, output) {
    const pr = Number(prNumber);
    assert(positive(pr) && sha(head, 40) && output, 'Expected PR number, full HEAD SHA and new output directory');
    const api = github('GH_TOKEN');
    const info = await api('/repos/' + repos['wiki-data'] + '/pulls/' + pr);
    assert(info.state === 'open' && info.head.sha === head && info.base.ref === 'main'
        && info.head.repo.full_name.toLowerCase() === repos['wiki-data'].toLowerCase(), 'Only current organization release branches are accepted');
    const base = info.base.sha;
    const main = await api('/repos/' + repos['wiki-data'] + '/git/ref/heads/main');
    assert.equal(base, main.object.sha, 'PR base is stale');
    // The lock-change push trigger examines at most 300 paths. A larger
    // release PR could pass preview but miss the automatic promotion job.
    assert(Number.isSafeInteger(info.changed_files) && info.changed_files >= 1 && info.changed_files <= 300,
        'Release PR must change at most 300 files; merge other work separately');
    let changedLock = false, seen = 0;
    for (let page = 1; seen < info.changed_files; page++) {
        const files = await api('/repos/' + repos['wiki-data'] + '/pulls/' + pr + '/files?per_page=100&page=' + page);
        assert(Array.isArray(files) && files.length > 0 && seen + files.length <= info.changed_files, 'PR file list changed');
        seen += files.length;
        if (files.some(file => file.filename === 'release/lock.json' && file.status !== 'removed')) changedLock = true;
    }
    const current = await api('/repos/' + repos['wiki-data'] + '/pulls/' + pr);
    assert(changedLock && current.head.sha === head && current.base.sha === base, 'Only the current release-lock PR can be built');
    // Lock is read as inert data. Forks cannot supply build inputs.
    const file = await api('/repos/' + repos['wiki-data'] + '/contents/release/lock.json?ref=' + head);
    assert(file.encoding === 'base64' && positive(file.size) && file.size <= 1024 * 1024, 'Missing locked release inputs');
    const lock = validateLock(JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')));
    const work = path.resolve(output);
    await fs.mkdir(work, { mode: 0o700 });
    const sources = path.join(work, 'sources'); await fs.mkdir(sources);
    async function checkout(key, target) {
        const dest = target || path.join(sources, key), commit = key === 'wiki-data' ? head : lock.repos[key];
        await command('git', ['clone', '--no-checkout', '--quiet', 'https://github.com/' + repos[key] + '.git', dest]);
        await command('git', ['checkout', '--quiet', '--detach', commit], { cwd: dest });
        const proof = await command('git', ['cat-file', 'commit', commit], { cwd: dest, capture: true });
        assert(proof.stdout.includes(Buffer.from('\ngpgsig ')), 'Missing commit signature: ' + key);
        return [dest, proof.stdout.toString('base64')];
    }
    const directories = {}, commits = {};
    for (const key of ownRepos.filter(key => key !== 'server')) [directories[key], commits[key]] = await checkout(key);
    const link = await command('git', ['ls-tree', 'HEAD', 'server'], { cwd: directories.wiki, capture: true });
    assert.equal(link.stdout.toString().trim(), '160000 commit ' + lock.repos.server + '\tserver', 'Lock differs from the Wiki submodule pin');
    [directories.server, commits.server] = await checkout('server', path.join(directories.wiki, 'server'));

    const gpgHome = path.join(work, 'gpg');
    await fs.mkdir(gpgHome, { mode: 0o700 });
    const publicKeys = process.env.BUILD_GIT_PUBLIC_KEYS;
    assert(publicKeys, 'Missing approved build Git public keys');
    await command('gpg', ['--homedir', gpgHome, '--batch', '--import'], {input: publicKeys, capture: true, label: 'Import approved source keys'});
    await verifySourceCommits({gpgHome, gitFingerprints: JSON.parse(process.env.BUILD_GIT_FINGERPRINTS ?? '{}')}, head, lock, commits, work);

    // This program runs in the build job, without deployment or attestation-write credentials.
    const require = createRequire(path.join(directories['wiki-data'], 'package.json'));
    const tools = require('./scripts/local_packages.cjs');
    const packageWork = path.join(work, 'package-work'); await fs.mkdir(packageWork);
    process.env.npm_execpath = path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
    // All repository inputs have been fetched. Build code receives no GitHub token.
    delete process.env.GH_TOKEN;
    delete process.env.BUILD_GIT_PUBLIC_KEYS;
    delete process.env.BUILD_GIT_FINGERPRINTS;
    const npm = tools.npmCLI();
    await tools.run([npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'],
        directories.contracts, tools.npmEnvironment(packageWork));
    const packages = await tools.packPackages(['contracts', 'resources', 'provider', 'db'].map(key => ({
        name: tools.readJSON(path.join(directories[key], 'package.json')).name, directory: directories[key],
        metadata: tools.readJSON(path.join(directories[key], 'package.json')),
    })), packageWork);
    const registry = await tools.startRegistry(packages);
    try {
        await tools.generateLock(directories.wiki, registry, packageWork);
        await tools.npmInstall(directories.wiki, registry, packageWork, { ci: true });
        tools.assertInstalled(directories.wiki);
    } finally { await registry.close(); }
    for (const task of ['check', 'build']) await command(process.execPath, [npm, 'run', task], { cwd: directories.wiki, label: 'Wiki ' + task });
    const payload = path.join(work, 'payload'); await fs.mkdir(payload);
    for (const item of packages) await fs.copyFile(item.filename, path.join(payload, path.basename(item.filename)));
    await writeJson(path.join(payload, 'packages.json'), packages.map(({ filename, name, metadata, integrity, shasum, files, bytes }) =>
        ({ filename: path.basename(filename), name, metadata, integrity, shasum, files, bytes })));
    assert.deepEqual((await fs.readdir(payload)).sort(), [...packageFiles].sort(), 'Unexpected npm package names');
    await checkApplicationTree(path.join(directories.wiki, '.output'));
    await command('tar', ['--dereference', '--hard-dereference', '-czf', path.join(payload, 'wiki-linux.tgz'), '-C', directories.wiki, '.output']);
    const files = Object.fromEntries(await Promise.all(payloadFiles.map(async name => [name, await hashFile(path.join(payload, name))])));
    await writeJson(path.join(work, 'build.json'), { schema: 1, pr, head, base, lock, commits, files });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) try {
    if (mode === 'build') await build(...args);
    else if (mode === 'seal') {
        const [source, out, repository, run, id, sha256] = args;
        const candidate = { ...await readJson(source), artifact: { repository, runId: Number(run), id: Number(id), sha256: sha256?.replace(/^sha256:/, '') } };
        await writeJson(out, validateCandidate(candidate));
    } else if (mode === 'inspect-app') {
        await checkApplicationTree(args[0]);
        console.log('Application tree is portable');
    } else throw new Error('Expected build, seal or inspect-app');
} catch (error) {
    console.error(error.message); process.exitCode = 1;
}
