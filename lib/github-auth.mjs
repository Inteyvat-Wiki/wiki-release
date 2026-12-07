import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { credential } from './io.mjs';
import { ownRepos, positive, repo, repos, shape } from './model.mjs';

const api = 'https://api.github.com';
const owner = repos['wiki-data'].split('/')[0];
const renewWithin = 5 * 60_000;
const readerPermissions = { actions: 'read', attestations: 'read', checks: 'read', contents: 'read', pull_requests: 'read' };
const installationToken = token => typeof token === 'string' && !/[^A-Za-z0-9_.-]/.test(token) && /^ghs_.+/.test(token);

export function githubAppScopes(config) {
    const short = name => {
        assert(repo(name) && name.split('/')[0].toLowerCase() === owner.toLowerCase(), 'Release repositories must belong to ' + owner);
        return name.split('/')[1];
    };
    const read = [...ownRepos.map(key => repos[key]), config.trust?.builderRepo, config.receiptsRepository];
    return {
        reader: { owner, repositories: [...new Set(read.map(short))], permissions: readerPermissions },
        receiptsWriter: { owner, repositories: [short(config.receiptsRepository)], permissions: { contents: 'write' } },
        dispatcher: { owner, repositories: [short(repos['wiki-data'])], permissions: { actions: 'write' } },
    };
}

export function appJwt(clientId, key, now) {
    assert(typeof clientId === 'string' && clientId.length >= 5 && clientId.length <= 128 && !/[^A-Za-z0-9_-]/.test(clientId), 'Invalid GitHub App Client ID');
    assert(key.asymmetricKeyType === 'rsa', 'Expected a GitHub App RSA private key');
    const seconds = Math.floor(now / 1000);
    const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
    const body = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: seconds - 60, exp: seconds + 9 * 60, iss: clientId });
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), key).toString('base64url');
}

export function installationTokenProvider(spec, scope, { fetcher = fetch, now = Date.now } = {}) {
    shape(spec, ['clientId', 'privateKey'], 'GitHub App credential');
    assert(typeof spec.privateKey === 'string' && path.isAbsolute(spec.privateKey), 'GitHub App private key must be a local absolute path');
    let cached, refreshing;
    async function mint() {
        const stat = await fs.lstat(spec.privateKey);
        assert(stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024
            && (process.platform === 'win32' || !(stat.mode & 0o077)), 'GitHub App private key must be a private regular file');
        const key = createPrivateKey(await fs.readFile(spec.privateKey));
        const jwt = appJwt(spec.clientId, key, now());
        const headers = { Authorization: 'Bearer ' + jwt, Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'inteyvat-wiki-release' };
        async function call(route, body) {
            const response = await fetcher(api + route, { method: body ? 'POST' : 'GET',
                headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
                body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(30_000) });
            assert(response.ok, 'GitHub App installation request failed: HTTP ' + response.status);
            return response.json();
        }
        const installation = await call('/orgs/' + scope.owner + '/installation');
        assert(positive(installation.id) && installation.account?.login?.toLowerCase() === scope.owner.toLowerCase(),
            'GitHub App is not installed on the expected organization');
        const result = await call('/app/installations/' + installation.id + '/access_tokens', {
            repositories: scope.repositories, permissions: scope.permissions,
        });
        const expires = Date.parse(result.expires_at);
        assert(installationToken(result.token) && expires > now(), 'GitHub returned an invalid App installation token');
        cached = { token: result.token, expires };
        return cached.token;
    }
    return async () => {
        if (cached?.expires - now() > renewWithin) return cached.token;
        if (!refreshing) refreshing = mint().finally(() => { refreshing = undefined; });
        return refreshing;
    };
}

const actionsTokens = { reader: 'RELEASE_READER_TOKEN', receiptsWriter: 'RELEASE_RECEIPTS_TOKEN', checker: 'CHECKS_TOKEN' };

export function createGitHubAuth(config) {
    const scopes = githubAppScopes(config);
    if (config.githubAuthMode === 'actions') {
        assert(process.env.GITHUB_ACTIONS === 'true', 'GitHub Actions installation tokens may only be used in an Actions job');
        return async role => {
            assert(Object.hasOwn(actionsTokens, role), 'Unavailable GitHub Actions credential: ' + role);
            const token = credential(actionsTokens[role]);
            assert(installationToken(token), 'Expected a GitHub App installation token: ' + role);
            return token;
        };
    }
    assert(config.githubAuthMode === undefined && config.githubApps && Object.hasOwn(config.githubApps, 'reader'),
        'Configure githubApps.reader with its Client ID and local private key');
    const providers = new Map();
    for (const [role, spec] of Object.entries(config.githubApps)) {
        assert(Object.hasOwn(scopes, role), 'Invalid host GitHub App role: ' + role);
        providers.set(role, installationTokenProvider(spec, scopes[role]));
    }
    return async role => {
        assert(providers.has(role), 'Missing GitHub App credential: ' + role);
        return providers.get(role)();
    };
}
