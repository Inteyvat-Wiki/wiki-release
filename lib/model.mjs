import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import inputVersions from '../ops/sandbox/input-versions.cjs';
import { publishedLocales } from './export-protocol.mjs';

export const repos = {
    'wiki-data': 'Inteyvat-Wiki/wiki-data', wiki: 'Inteyvat-Wiki/wiki', server: 'Inteyvat-Wiki/wiki-server',
    contracts: 'Inteyvat-Wiki/wiki-contracts', resources: 'Inteyvat-Wiki/resource-tools',
    provider: 'Inteyvat-Wiki/GenshinData-scripts', db: 'Inteyvat-Wiki/genshin-db', game: 'DimbreathBot/AnimeGameData',
};
export const ownRepos = Object.keys(repos).filter(key => key !== 'game');
export const packageFiles = [
    'inteyvat-wiki-wiki-contracts-0.1.0.tgz', 'inteyvat-wiki-resource-tools-0.1.0.tgz',
    'inteyvat-wiki-genshin-data-scripts-0.1.0.tgz', 'inteyvat-wiki-genshin-db-0.1.0.tgz', 'packages.json',
];
export const payloadFiles = [...packageFiles, 'wiki-linux.tgz'];
export const provenancePath = 'common/release-provenance.json';
export const sha = (v, n = 64) => typeof v === 'string' && v.length === n && /^[a-f0-9]+$/.test(v);
export const safeId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v);
export const repo = v => typeof v === 'string' && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(v)
    && v.split('/').every(part => part !== '.' && part !== '..');
export const positive = v => Number.isSafeInteger(v) && v > 0;
export const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function shape(v, keys, label) {
    assert(record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)), 'Invalid ' + label);
}
export function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (record(value)) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    assert(value === null || ['string', 'boolean'].includes(typeof value) || Number.isSafeInteger(value), 'Non-JSON or unsafe canonical value');
    return JSON.stringify(value);
}
export const hash = data => createHash('sha256').update(data).digest('hex');
export async function hashFile(file) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex');
}
export function validateResourceVersions(value) {
    shape(value, ['animeStudio', 'client'], 'resource versions');
    assert(inputVersions.validClientVersion(value.client), 'Expected a readable client version (e.g. 7.2.0)');
    assert(inputVersions.validStudioVersion(value.animeStudio), 'Expected the AnimeStudio ProductVersion');
    return value;
}
export function validateLock(value) {
    shape(value, Object.hasOwn(value ?? {}, 'history') ? ['repos', 'versions', 'inputs', 'history'] : ['repos', 'versions', 'inputs'], 'release lock');
    shape(value.repos, Object.keys(repos).filter(key => key !== 'wiki-data'), 'repository lock');
    for (const commit of Object.values(value.repos)) assert(sha(commit, 40), 'A full locked commit is required');
    if (value.history !== undefined) {
        const history = value.history;
        assert(Array.isArray(history) && history.length >= 1 && history.length <= 32
            && history.every(commit => sha(commit, 40)) && new Set(history).size === history.length
            && history.includes(value.repos.game), 'Invalid locked game history commits');
    }
    assert(record(value.inputs) && Object.keys(value.inputs).length > 0, 'Locked export inputs are required');
    validateResourceVersions(value.versions);
    for (const key of ['asset-map', 'animestudio-archive', 'client-assets-manifest'])
        assert(Object.hasOwn(value.inputs, key), 'Missing locked export input: ' + key);
    for (const [key, digest] of Object.entries(value.inputs)) assert(safeId(key) && sha(digest), 'Invalid export input digest');
    return value;
}
export const lockedHistory = lock => lock.history ?? [lock.repos.game];
export function validateCandidate(value) {
    shape(value, ['schema', 'pr', 'head', 'base', 'lock', 'artifact', 'files', 'commits'], 'candidate');
    assert(value.schema === 1 && positive(value.pr) && sha(value.head, 40) && sha(value.base, 40), 'Invalid PR identity');
    validateLock(value.lock);
    shape(value.artifact, ['repository', 'runId', 'id', 'sha256'], 'artifact');
    assert(repo(value.artifact.repository) && positive(value.artifact.runId) && positive(value.artifact.id) && sha(value.artifact.sha256), 'Invalid Actions artifact');
    shape(value.files, payloadFiles, 'payload files');
    assert(Object.values(value.files).every(v => sha(v)), 'Invalid payload hash');
    shape(value.commits, ownRepos, 'commit evidence');
    for (const object of Object.values(value.commits)) {
        assert(typeof object === 'string' && object.length < 256_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(object)
            && Buffer.from(object, 'base64').toString('base64') === object, 'Invalid raw commit evidence');
    }
    return value;
}
export function candidateId(candidate) { return hash(canonical(validateCandidate(candidate))); }
export async function seal(kind, body, privateFile) {
    const key = createPrivateKey(await fs.readFile(privateFile));
    assert.equal(key.asymmetricKeyType, 'ed25519', 'Expected Ed25519 private key');
    const document = { schema: 1, kind, body };
    return { ...document, signature: sign(null, Buffer.from(canonical(document)), key).toString('base64') };
}
export async function unseal(envelope, kind, publicFile) {
    shape(envelope, ['schema', 'kind', 'body', 'signature'], 'signed document');
    assert(envelope.schema === 1 && envelope.kind === kind && typeof envelope.signature === 'string'
        && /^[A-Za-z0-9+/]{86}==$/.test(envelope.signature), 'Wrong signature domain or encoding');
    const unencoded = Buffer.from(envelope.signature, 'base64');
    assert.equal(unencoded.toString('base64'), envelope.signature, 'Non-canonical signature bytes');
    const { signature: _, ...document } = envelope;
    const key = createPublicKey(await fs.readFile(publicFile));
    assert.equal(key.asymmetricKeyType, 'ed25519', 'Expected Ed25519 public key');
    assert(verify(null, Buffer.from(canonical(document)), key, unencoded), 'Signature did not verify: ' + kind);
    return envelope.body;
}
export function payloadId(manifest) {
    assert(manifest?.schema === 1 && Array.isArray(manifest.files), 'Invalid data manifest');
    return hash(canonical(manifest.files.filter(entry => entry.path !== provenancePath)));
}
export function assertCoverage(report) {
    assert(report?.phase === 'all' && report.caseName == null && report.failed === 0
        && Array.isArray(report.failures) && report.failures.length === 0, 'Full API/UI report did not pass');
    assert(record(report.stats) && Object.values(report.stats).length > 5, 'Missing check coverage');
    const groups = Object.entries(report.stats);
    assert(groups.every(([, v]) => Number.isSafeInteger(v.passed) && v.passed >= 0 && v.failed === 0
        && (v.skipped ?? 0) === 0), 'Failures or skipped checks');
    for (const lang of publishedLocales) {
        for (const category of ['character', 'weapon', 'artifact', 'book', 'material', 'readable', 'living_being',
            'geography', 'chapter_group', 'task', 'npc', 'quest_item', 'serenitea', 'tcg', 'miliastra', 'misc', 'outfit']) {
            assert(groups.some(([k,v]) => k === lang + '/' + category + '/details' && v.passed > 0), 'No detail coverage for ' + lang + '/' + category);
        }
        assert(groups.some(([k,v]) => k === lang + '/search' && v.passed > 0), 'No search coverage for ' + lang);
        assert(groups.some(([k,v]) => k === 'ui/locales/' + lang && v.passed > 0), 'No browser coverage for ' + lang);
    }
}
export async function readJson(file, limit = 8 * 1024 * 1024) {
    const handle = await fs.open(file, 'r');
    try {
        const stat = await handle.stat();
        assert(stat.isFile() && stat.size <= limit, 'JSON file exceeds its size budget');
        return JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
}
export async function writeJson(file, value) {
    const directory = await fs.mkdtemp(path.join(path.dirname(file), '.write-'));
    const staging = path.join(directory, 'body');
    try {
        await fs.writeFile(staging, canonical(value) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.link(staging, file); // expose complete result without replacing another writer
    } finally {
        await fs.unlink(staging).catch(e => { if (e.code !== 'ENOENT') throw e; });
        await fs.rmdir(directory);
    }
}
export function safeUrl(input, label) {
    const url = new URL(input);
    assert(!url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))), 'Unsafe URL for ' + label);
    return url;
}
