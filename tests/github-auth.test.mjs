import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGitHubAuth, githubAppScopes, installationTokenProvider } from '../lib/github-auth.mjs';

const config = {trust: {builderRepo: 'Inteyvat-Wiki/wiki-release'}, receiptsRepository: 'Inteyvat-Wiki/wiki-release-receipts'};
const clientId = 'IvFixture123';

test('GitHub App scopes separate build reads, receipt writes and workflow dispatch', () => {
    const {reader, receiptsWriter, dispatcher} = githubAppScopes(config);
    assert.equal(reader.owner, 'Inteyvat-Wiki');
    assert.deepEqual([...reader.repositories].sort(), ['GenshinData-scripts', 'genshin-db', 'resource-tools', 'wiki',
        'wiki-contracts', 'wiki-data', 'wiki-release', 'wiki-release-receipts', 'wiki-server'].sort());
    assert(Object.values(reader.permissions).every(value => value === 'read'));
    assert.deepEqual(receiptsWriter, {owner: reader.owner, repositories: ['wiki-release-receipts'], permissions: {contents: 'write'}});
    assert.deepEqual(dispatcher, {owner: reader.owner, repositories: ['wiki-data'], permissions: {actions: 'write'}});
    assert.throws(() => githubAppScopes({...config, receiptsRepository: 'somewhere-else/receipts'}), /belong to Inteyvat-Wiki/);
});

test('host installation tokens are scoped, reused, and refreshed before expiry without concurrent relogins', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-github-auth-test-'));
    t.after(() => fs.rm(root, {recursive: true, force: true}));
    const privateKey = path.join(root, 'fixture.pem');
    const keys = generateKeyPairSync('rsa', {modulusLength: 2048});
    await fs.writeFile(privateKey, keys.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
    const scope = githubAppScopes(config).receiptsWriter;
    let time = 1_800_000_000_000;
    const calls = []; let issued = 0;
    async function fetcher(url, options) {
        calls.push(url);
        assert.equal(options.redirect, 'error');
        const [encodedHeader, encodedClaim, encodedSignature] = options.headers.Authorization.slice('Bearer '.length).split('.');
        assert.deepEqual(JSON.parse(Buffer.from(encodedHeader, 'base64url')), {alg: 'RS256', typ: 'JWT'});
        assert.deepEqual(JSON.parse(Buffer.from(encodedClaim, 'base64url')), {iat: time / 1000 - 60, exp: time / 1000 + 540, iss: clientId});
        assert(verify('RSA-SHA256', Buffer.from(encodedHeader + '.' + encodedClaim), keys.publicKey, Buffer.from(encodedSignature, 'base64url')));
        if (options.method === 'GET') {
            assert.equal(url, 'https://api.github.com/orgs/Inteyvat-Wiki/installation');
            return Response.json({id: 42, account: {login: 'Inteyvat-Wiki'}});
        }
        assert.equal(url, 'https://api.github.com/app/installations/42/access_tokens');
        assert.deepEqual(JSON.parse(options.body), {repositories: ['wiki-release-receipts'], permissions: {contents: 'write'}});
        return Response.json({token: 'ghs_42_JWT.fixture.' + ++issued, expires_at: new Date(time + 60 * 60_000).toISOString()});
    }
    const getToken = installationTokenProvider({clientId, privateKey}, scope, {fetcher, now: () => time});
    assert.deepEqual(await Promise.all([getToken(), getToken()]), ['ghs_42_JWT.fixture.1', 'ghs_42_JWT.fixture.1']);
    assert.equal(calls.length, 2);
    time += 54 * 60_000;
    assert.equal(await getToken(), 'ghs_42_JWT.fixture.1');
    time += 2 * 60_000;
    assert.equal(await getToken(), 'ghs_42_JWT.fixture.2');
    assert.equal(calls.length, 4);
});

test('Actions mode consumes only installation tokens; a builder read token cannot act as the checker', async () => {
    const keys = ['GITHUB_ACTIONS', 'RELEASE_READER_TOKEN', 'CHECKS_TOKEN'];
    const previous = keys.map(key => process.env[key]);
    try {
        process.env.GITHUB_ACTIONS = 'true';
        process.env.RELEASE_READER_TOKEN = 'ghs_1_a.b.c';
        delete process.env.CHECKS_TOKEN;
        const auth = createGitHubAuth({...config, githubAuthMode: 'actions'});
        assert.equal(await auth('reader'), 'ghs_1_a.b.c');
        await assert.rejects(auth('checker'), /CHECKS_TOKEN/);
        process.env.CHECKS_TOKEN = 'github_pat_fixture';
        await assert.rejects(auth('checker'), /installation token/);
    } finally {
        keys.forEach((key, i) => {
            if (previous[i] === undefined) delete process.env[key];
            else process.env[key] = previous[i];
        });
    }
});
