import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertCoverage, candidateId, hash, ownRepos, payloadFiles, payloadId, provenancePath, repos,
    seal, unseal, validateCandidate, writeJson } from '../lib/model.mjs';
import { artifact, assertBuildRun, currentPR, evidenceStore, github, verifySourceObjects } from '../lib/github.mjs';
import { dataManifest, installed, checkStoredFiles, site, upload, waitForSearch } from '../lib/site.mjs';
import { checkGitHub, verifyReceipt } from '../lib/release.mjs';
import { poll } from '../lib/io.mjs';
import { checkApplicationTree } from '../bin/build-candidate.mjs';
import { publishedLocales } from '../lib/export-protocol.mjs';

const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'd'.repeat(40);
const app = 'c'.repeat(64), other = 'f'.repeat(64);
const lock = { repos: Object.fromEntries(Object.keys(repos).filter(r => r !== 'wiki-data').map(key => [key, head])),
    versions: {client: '7.2.0', animeStudio: '1.1.0+abcd123'},
    inputs: { 'asset-map': other, 'animestudio-archive': other, 'client-assets-manifest': other } };
const candidate = {
    schema: 1, pr: 21, head, base, lock, artifact: { repository: 'Inteyvat-Wiki/wiki-release', id: 23, runId: 24, sha256: other },
    files: Object.fromEntries(payloadFiles.map(k => [k, app])),
    commits: Object.fromEntries(ownRepos.map(k => [k, Buffer.from(k).toString('base64')])),
};
async function tmp(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-release-test-'));
    t.after(async () => {
        assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert(path.basename(root).startsWith('wiki-release-test-'));
        await fs.rm(root, { force: true, recursive: true });
    });
    return root;
}
async function keys(t) {
    const root = await tmp(t), { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const priv = path.join(root, 'key.pem'), pub = path.join(root, 'pub.pem');
    await fs.writeFile(priv, privateKey.export({ format: 'pem', type: 'pkcs8' }));
    await fs.writeFile(pub, publicKey.export({ format: 'pem', type: 'spki' }));
    return { priv, pub };
}
const stats = Object.fromEntries(publishedLocales.flatMap(lang => [
    'character', 'weapon', 'artifact', 'book', 'material', 'readable', 'living_being', 'geography', 'chapter_group',
    'task', 'npc', 'quest_item', 'serenitea', 'tcg', 'miliastra', 'misc', 'outfit',
].map(cat => [lang + '/' + cat + '/details', { passed: 2, failed: 0 }])
    .concat([[lang + '/search', {passed:1,failed:0}], ['ui/locales/' + lang, {passed:1,failed:0}]])));
const report = { phase: 'all', failed: 0, stats, failures: [] };

test('a signed acceptance report must cover API details, search and browser routes in every locale', () => {
    assert.doesNotThrow(() => assertCoverage(report));
    const withoutJapanese = { ...stats }; delete withoutJapanese['ja/character/details'];
    assert.throws(() => assertCoverage({ ...report, stats: withoutJapanese }), /No detail coverage for ja\/character/);
    const withoutTurkishSearch = { ...stats }; delete withoutTurkishSearch['tr/search'];
    assert.throws(() => assertCoverage({ ...report, stats: withoutTurkishSearch }), /No search coverage for tr/);
    const withoutThaiBrowser = { ...stats }; delete withoutThaiBrowser['ui/locales/th'];
    assert.throws(() => assertCoverage({ ...report, stats: withoutThaiBrowser }), /No browser coverage for th/);
});

test('Actions archive redirects use the GitHub API media type; raw Release assets use octet-stream', async t => {
    const zip = Buffer.from('test bytes that are not the signed archive');
    const seen = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        seen.push([init.headers.Accept, init.redirect]);
        if (url.endsWith('/actions/artifacts/23')) return Response.json({digest: 'sha256:' + other, workflow_run: {id: 24}});
        if (url.endsWith('/actions/artifacts/23/zip')) return new Response(zip);
        if (url.includes('/releases/tags/')) return Response.json({id: 40});
        if (url.endsWith('/releases/40/assets')) return Response.json([{name: 'receipt.json', id: 51, size: 11}]);
        if (url.endsWith('/releases/assets/51')) return new Response('{"ok":true}');
        throw new Error('Unexpected mock route ' + url);
    });
    const api = github(() => 'test-token');
    const root = await tmp(t);
    await assert.rejects(artifact(api, candidate, path.join(root, 'archive'), []), /Actions archive hash mismatch/);
    assert.deepEqual(await evidenceStore(api, 'Inteyvat-Wiki/wiki-release-receipts', candidate).get('receipt.json'), {ok: true});
    assert.deepEqual(seen, [
        ['application/vnd.github+json', 'error'], ['application/vnd.github+json', 'follow'],
        ['application/vnd.github+json', 'error'], ['application/vnd.github+json', 'error'],
        ['application/octet-stream', 'follow'],
    ]);
});

test('candidate identity binds the full lock, package bytes, proof, base and build run', () => {
    assert.equal(validateCandidate(candidate), candidate);
    assert.equal(candidateId(candidate), candidateId(JSON.parse(JSON.stringify(candidate))));
    for (const changed of [{...candidate, base: head}, {...candidate, files:{...candidate.files,'wiki-linux.tgz':other}},
        {...candidate, artifact:{...candidate.artifact,id:92}}, {...candidate, lock:{...lock, versions:{...lock.versions, client:'7.1.0'}}}])
        assert.notEqual(candidateId(changed), candidateId(candidate));
    assert.throws(() => candidateId({...candidate, extra:'ref'}), /Invalid candidate/);
    assert.throws(() => candidateId({...candidate, lock:{...lock, repos:{...lock.repos,game:'main'}}}), /full locked commit/);
});
test('unsigned commit objects are accepted only when they match every pinned commit SHA', async t => {
    const work = await tmp(t);
    const raw = Buffer.from('tree ' + 'a'.repeat(40) + '\n' +
        'author Fixture <test@example.invalid> 1700000000 +0000\n' +
        'committer Fixture <test@example.invalid> 1700000000 +0000\n\nUnsigned fixture\n');
    const digest = createHash('sha1').update('commit ' + raw.length + '\0').update(raw).digest('hex');
    const repos = Object.fromEntries(ownRepos.filter(key => key !== 'wiki-data').map(key => [key, digest]));
    const commits = Object.fromEntries(ownRepos.map(key => [key, raw.toString('base64')]));
    await verifySourceObjects(digest, {repos}, commits, work);
    const changed = {...commits, server: Buffer.concat([raw, Buffer.from('tampered\n')]).toString('base64')};
    await assert.rejects(verifySourceObjects(digest, {repos}, changed, work), /Commit evidence digest mismatch: server/);
});
test('proof signatures, embedded sources, attestations and coverage fail closed', async t => {
    const { priv, pub } = await keys(t), id = candidateId(candidate);
    const c = { candidate, id, candidateSha256: other, candidateBytes:'Y2FuZGlkYXRl', attestation:'artifact-proof\n',
        config: { keys: { exportPublic: pub, previewPublic: pub } } };
    const provenance = await seal('data-export', { candidate:id,candidateSha256:other,candidateBytes:c.candidateBytes,attestation:c.attestation,
        sources:candidate.commits,payload:app,versions:lock.versions }, priv);
    await assert.rejects(unseal(provenance, 'preview-receipt', pub), /Wrong signature domain/);
    await assert.rejects(unseal({...provenance,body:{...provenance.body,payload:other}},'data-export',pub), /Signature did not verify/);
    const body = { candidate:id,releaseId:app,application:app,provenance,sources:candidate.commits,
        candidateSha256:other,attestation:c.attestation,report,versions:lock.versions };
    assert.equal((await verifyReceipt(c, await seal('preview-receipt',body,priv))).releaseId,app);
    for (const changed of [{...body,candidate:app}, {...body,attestation:'other'}, {...body,sources:{...body.sources,server:'wrong'}},
        {...body,versions:{...lock.versions,animeStudio:'1.2.0'}},
        {...body,provenance:await seal('data-export',{...provenance.body,versions:{...lock.versions,client:'7.1.0'}},priv)},
        {...body,report:{...report,phase:'api'}}, {...body,report:{...report,stats:{...stats,'zh_hans/book/details':{passed:0,failed:0}}}}]) {
        await assert.rejects(verifyReceipt(c,await seal('preview-receipt',changed,priv)));
    }
    assert.throws(() => assertCoverage({...report,caseName:'only-one'}), /Full API\/UI/);
});
test('authoritative GitHub PR lock and exact current merge are required', async () => {
    const full_name = repos['wiki-data'];
    const pr = { head:{sha:head,repo:{full_name}},base:{sha:base,ref:'main',repo:{full_name}},
        state:'open',merged:false };
    const content = {encoding:'base64',size:200,content:Buffer.from(JSON.stringify(lock)).toString('base64')};
    const cases = {};
    async function api(route) {
        const key = route.replace('/repos/' + full_name, '');
        assert(Object.hasOwn(cases,key), key); return cases[key];
    }
    cases['/pulls/21'] = pr; cases['/contents/release/lock.json?ref='+head] = content;
    cases['/git/ref/heads/main'] = {object:{sha:base}};
    await currentPR(api,candidate);
    cases['/git/ref/heads/main'].object.sha = merge;
    await assert.rejects(currentPR(api,candidate),/current protected base/);
    cases['/pulls/21'] = {...pr,state:'closed',merged:true,merge_commit_sha:merge};
    cases['/git/commits/'+merge] = {parents:[{sha:base},{sha:head}],tree:{sha:head}};
    cases['/git/commits/'+head] = {tree:{sha:head}};
    await currentPR(api,candidate,{merged:true});
    cases['/git/commits/'+merge].tree.sha = base;
    await assert.rejects(currentPR(api,candidate,{merged:true}), /Merged tree differs/);
});

test('a signed preview failure remains a failed gate and cannot be used as successful evidence', async t => {
    const { priv, pub } = await keys(t);
    const id = candidateId(candidate), full_name = repos['wiki-data'];
    const failure = await seal('preview-failure',{candidate:id,releaseId:app,candidateSha256:other,phase:'acceptance',versions:lock.versions},priv);
    const c = { candidate, id, candidateSha256:other, config:{keys:{previewPublic:pub}}, options:{},
        readEvidence:{get:async () => failure},
        api: async route => {
            if(route.includes('/pulls/')) return {head:{sha:head,repo:{full_name}},base:{sha:base,ref:'main',repo:{full_name}},state:'open'};
            if(route.includes('/contents/')) return {encoding:'base64',size:200,content:Buffer.from(JSON.stringify(lock)).toString('base64')};
            return {object:{sha:base}};
        },
    };
    await assert.rejects(checkGitHub(c),/signed preview reported failure/);
    await assert.rejects(verifyReceipt(c,failure),/Wrong signature domain/);
});
test('upload uses exact prior version, verifies frame and reconciles lost ACK without a duplicate POST', async t => {
    const root = await tmp(t);
    await fs.mkdir(path.join(root,'common'));
    await fs.writeFile(path.join(root,'common/menu.json'),'{}\n');
    await fs.writeFile(path.join(root,'common/image-requests.json'),'{}\n');
    const before = await dataManifest(root);
    await writeJson(path.join(root,provenancePath), {fixture:true});
    const manifest = await dataManifest(root);
    assert.equal(payloadId(manifest),payloadId(before));
    assert.equal(manifest.files.length,2);
    let releaseId = null, posts = 0;
    const token = 'e'.repeat(64);
    const server = http.createServer(async (req,res) => {
        try {
            assert.equal(req.headers.authorization,'Bearer '+token);
            const json=value=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
            if (req.method === 'GET') return json({schema:1,releaseId,limits:{maxFiles:100,maxFileBytes:1000,maxTotalBytes:4000,maxManifestBytes:5000}});
            posts++;
            assert.equal(req.headers['x-wiki-base-release'],'none');
            const blocks=[];for await (const chunk of req) blocks.push(chunk);
            const body=Buffer.concat(blocks), magic=Buffer.from('INTEYVAT-WIKI-DATA/1\n');
            assert(body.subarray(0,magic.length).equals(magic));
            assert.equal(body.length,Number(req.headers['content-length']));
            const start=magic.length+4,end=start+body.readUInt32BE(magic.length);
            const encoded=body.subarray(start,end);
            assert.deepEqual(JSON.parse(encoded),manifest);
            const payload = body.subarray(end,-32);
            let offset=0;
            for (const f of manifest.files) {
                assert.equal(hash(payload.subarray(offset,offset+f.size)),f.sha256);
                offset+=f.size;
            }
            releaseId = hash(encoded);
            assert.equal(body.subarray(-32).toString('hex'),releaseId);
            res.destroy(); // simulated loss of response after successful publication
        } catch(e) { res.statusCode=500;res.end(e.message); }
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
    const api=site('http://127.0.0.1:'+server.address().port,token);
    const expected=hash(JSON.stringify(manifest));
    assert.equal(await upload(api,root,manifest,null),expected);
    assert.equal(await upload(api,root,manifest,null),expected);
    assert.equal(posts,1);
    const changed = structuredClone(manifest); changed.files[0].sha256 = other;
    await assert.rejects(upload(api,root,changed,null), /base changed/);
    assert.equal(posts,1);
});
test('installed data and index must match the exact preview release', async t => {
    const root=await tmp(t), base=path.join(await fs.realpath(root),'data');
    const source=path.join(root,'input');
    await fs.mkdir(path.join(source,'common'),{recursive:true});
    await writeJson(path.join(source,provenancePath),{fixture:true});
    const manifest=await dataManifest(source), raw=JSON.stringify(manifest), id=hash(raw);
    const dir=path.join(base+'.publish','releases',id);
    await fs.mkdir(path.dirname(dir),{recursive:true});
    await fs.cp(source,dir,{recursive:true});
    await fs.writeFile(path.join(dir,'.manifest.json'),raw);
    const released=await installed(base,id);
    await checkStoredFiles(released);
    await fs.writeFile(path.join(dir,provenancePath),'tampered');
    await assert.rejects(installed(base,id),/provenance hash mismatch/);
    let built=false;
    await waitForSearch(async (url, opts) => {
        assert.equal(url,'/api/admin/search'); if (opts?.method === 'POST') built=true;
        return {current:id,fresh:built,index:built?{release:id}:null};
    },id,{timeoutMs:20,intervalMs:1});
    assert(built);
    await assert.rejects(waitForSearch(async()=>({current:id,fresh:true,index:{release:other}}),id,{timeoutMs:10,intervalMs:1}),/Timed out/);
});

test('gateway serves the previous slot until one atomic switch, and never forwards admin requests', async t => {
    const root = await tmp(t), pointer = path.join(root, 'active.json');
    async function listen(handler) {
        const server = http.createServer(handler);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        return server;
    }
    const shutdown = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
    const a = await listen((req,res) => res.end(req.headers.authorization || 'slot-a'));
    const b = await listen((req,res) => res.end(req.headers.authorization || 'slot-b'));
    t.after(()=>Promise.all([shutdown(a),shutdown(b)]));
    const reserve = await listen(), port = reserve.address().port;
    await shutdown(reserve);
    const script = fileURLToPath(new URL('../ops/gateway.mjs', import.meta.url));
    await writeJson(pointer,{candidate:app,release:app,slot:'a'});
    const child = spawn(process.execPath, [script,pointer,String(port),String(a.address().port),String(b.address().port)], {stdio:'ignore'});
    const exited = new Promise(resolve=>child.once('exit',resolve));
    t.after(()=>{child.kill();return exited;});
    const url='http://127.0.0.1:'+port;
    await poll(()=>fetch(url).catch(()=>false),{timeoutMs:5000,intervalMs:30,label:'gateway'});
    assert.equal(await (await fetch(url,{headers:{authorization:'Bearer not-forwarded'}})).text(),'slot-a');
    assert.equal((await fetch(url+'/api/admin/data')).status,404);
    assert.equal((await fetch(url,{method:'POST'})).status,405);
    const next=path.join(root,'next.json');
    await writeJson(next,{candidate:other,release:other,slot:'b'});
    await fs.rename(next,pointer);
    assert.equal(await (await fetch(url)).text(),'slot-b');
});

test('Nitro internal links may be packaged, but external and cyclic links may not', async t => {
    const root = await tmp(t), output = path.join(root,'.output');
    await fs.mkdir(output);
    await fs.writeFile(path.join(output,'target.mjs'),'export {};');
    await fs.writeFile(path.join(root,'outside.mjs'),'private');
    try {
        await fs.symlink('target.mjs',path.join(output,'internal.mjs'),'file');
    } catch (e) {
        if (e.code === 'EPERM' && process.platform === 'win32') { t.skip('Windows symlink privilege unavailable'); return; }
        throw e;
    }
    await checkApplicationTree(output);
    await fs.symlink(path.join(root,'outside.mjs'),path.join(output,'escape.mjs'),'file');
    await assert.rejects(checkApplicationTree(output),/outside \.output/);
    await fs.unlink(path.join(output,'escape.mjs'));
    await fs.symlink(output,path.join(output,'cycle'),'dir');
    await assert.rejects(checkApplicationTree(output),/Cycle/);
});

test('a candidate requires a completed manual run from the exact approved main workflow', () => {
    const trust = {workflow: '.github/workflows/candidate.yml', workflowSha: 'a'.repeat(40)};
    const run = {id: 456, status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
        head_branch: 'main', head_sha: trust.workflowSha, path: trust.workflow + '@main'};
    assert.doesNotThrow(() => assertBuildRun(run, trust, 456));
    for (const change of [{id: 1}, {status: 'in_progress'}, {conclusion: 'failure'}, {head_sha: 'b'.repeat(40)},
        {head_branch: 'test'}, {path: '.github/workflows/test.yml@main'}, {event: 'pull_request'}])
        assert.throws(() => assertBuildRun({...run, ...change}, trust, 456), /approved successful build/);
});
