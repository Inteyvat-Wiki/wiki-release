'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {LIMITS, planSourceBundle, createSourceBundle, verifySourceBundle, main} = require('./source_bundle.cjs');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function repositoryAdapter(source, names, staged = []) {
    return (directory, args) => {
        assert.equal(directory, source);
        if (args.join(' ') === 'rev-parse --show-toplevel') return Buffer.from(source + '\n');
        if (args.join(' ') === 'ls-files --cached --others --exclude-standard -z') return Buffer.from(names.length ? names.join('\0') + '\0' : '');
        assert.deepEqual(args, ['ls-files', '--stage', '-z']);
        return Buffer.from(staged.map(({name, mode = '100644', stage = '0'}) => `${mode} ${'0'.repeat(40)} ${stage}\t${name}\0`).join(''));
    };
}
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-source-bundle-'));
    t.after(() => {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert(path.basename(root).startsWith('wiki-source-bundle-') && !fs.lstatSync(root).isSymbolicLink());
        fs.rmSync(root, {recursive: true, force: true});
    });
    const source = path.join(root, 'repo'); fs.mkdirSync(source);
    const destination = path.join(root, 'bundle');
    function write(name, bytes = 'synthetic\n') {
        const filename = path.join(source, ...name.split('/'));
        fs.mkdirSync(path.dirname(filename), {recursive: true}); fs.writeFileSync(filename, bytes); return filename;
    }
    function gitAdapter(names, staged = []) {
        return repositoryAdapter(source, names, staged);
    }
    return {root, source, destination, write, gitAdapter};
}
function readManifest(destination) { return JSON.parse(fs.readFileSync(path.join(destination, 'manifest.json'))); }
function verify(report) { return verifySourceBundle({directory: report.destination, expectedManifestSha256: report.manifestSha256}); }

function submoduleFixture(t) {
    const f = fixture(t); f.write('index.ts'); f.write('server/api/status.ts', 'uncommitted server source');
    const childRoot = path.join(f.source, 'server');
    const parentNames = ['index.ts', 'server'], parentStage = [{name: 'server', mode: '160000'}];
    const childNames = ['api/status.ts'], childStage = [{name: 'api/status.ts'}];
    const parent = repositoryAdapter(f.source, parentNames, parentStage), child = repositoryAdapter(childRoot, childNames, childStage);
    const git = (directory, args) => directory === f.source ? parent(directory, args) : child(directory, args);
    return {...f, childRoot, parentNames, parentStage, childNames, childStage, git, submodules: ['server']};
}

test('snapshot includes working-tree edits and new files, omits deleted files, and is reproducible', t => {
    const f = fixture(t);
    f.write('tracked.cjs', 'UNCOMMITTED WORKTREE BYTES'); f.write('new source/中文.ts', 'new'); f.write('empty.txt', '');
    const git = f.gitAdapter(['tracked.cjs', 'deleted.ts', 'new source/中文.ts', 'tracked.cjs', 'empty.txt'],
        [{name: 'tracked.cjs'}, {name: 'deleted.ts'}]);
    const report = createSourceBundle({...f, git});
    assert.deepEqual(report.missing, ['deleted.ts']); assert.equal(report.fileCount, 3);
    assert.equal(fs.readFileSync(path.join(report.sourceDirectory, 'tracked.cjs'), 'utf8'), 'UNCOMMITTED WORKTREE BYTES');
    const manifest = readManifest(f.destination);
    assert.deepEqual(manifest.files.map(file => file.path), ['empty.txt', 'new source/中文.ts', 'tracked.cjs']);
    assert.equal(manifest.files.at(-1).sha256, digest('UNCOMMITTED WORKTREE BYTES'));
    assert(!JSON.stringify(manifest).includes(f.root));
    assert.equal(verify(report).fileCount, 3);
    const second = createSourceBundle({...f, destination: f.destination + '-second', git});
    assert.equal(report.manifestSha256, second.manifestSha256);
    assert.deepEqual(fs.readFileSync(path.join(report.destination, 'manifest.json')), fs.readFileSync(path.join(second.destination, 'manifest.json')));
});

test('project source, assets and example configuration are not confused with generated/private data', t => {
    const f = fixture(t);
    const names = ['src/data/maps.js', 'src/data/data.d.ts', 'assets/images/mess/inteyvat.png',
        'app/assets/css/main.css', 'app/assets/images/logo.svg', 'public/favicon.ico', 'design/icons.zip',
        'scripts/local_packages.cjs', 'config/pipeline.cjs', 'nuxt.config.ts', 'package-lock.json',
        '.env.example', '.env.production.example', 'wiki-data.config.example.json', 'config.local.example.json'];
    for (const name of names) f.write(name);
    const report = createSourceBundle({...f, git: f.gitAdapter(names)});
    assert.equal(report.fileCount, names.length); assert.deepEqual(report.excluded, []); verify(report);
});

test('prohibited inputs remain excluded even if Git lists them as tracked', t => {
    const f = fixture(t); f.write('index.ts');
    const denied = ['.git/config', 'nested/.git/config', 'node_modules/pkg/index.js', 'app/node_modules/pkg/index.js',
        'data/export.json', '.cache/input.bin', 'tmp/raw.bin', '.tmp/raw.bin', '.work/raw.bin',
        'src/images/large.png', 'src/lua/chunk.lua', 'src/map-data/map.json', 'ExcelBinOutput/items.json',
        'client/Genshin_Data/input', 'client/TextMap/text.json', 'input/game.blk', 'input/game.bundle', 'input/code.luac',
        '.env', '.env.production', 'app/.env.local', 'wiki-data.config.json', 'wiki-data.config.production.json', 'config/private.json',
        'config/runtime.local.json', '.npmrc', '.yarnrc.yml', '.gitconfig', '.git-credentials', '.aws/credentials', '.ssh/id_rsa',
        '.vscode/settings.json', '.secrets/token.json', 'key.pem'];
    for (const name of denied) f.write(name, 'DO NOT COPY');
    const names = ['index.ts', ...denied], report = createSourceBundle({...f, git: f.gitAdapter(names, names.map(name => ({name})))});
    assert.equal(report.fileCount, 1); assert.equal(report.excluded.length, denied.length);
    assert.deepEqual(fs.readdirSync(report.sourceDirectory), ['index.ts']); verify(report);
});

test('new destination is mandatory; source, existing files and directories are never overwritten', t => {
    const f = fixture(t); f.write('index.ts'); const git = f.gitAdapter(['index.ts']);
    for (const destination of [f.source, path.join(f.source, 'out'), path.join(f.source, 'index.ts')])
        assert.throws(() => createSourceBundle({...f, destination, git}), /new directory|outside source/);
    fs.mkdirSync(f.destination); const sentinel = path.join(f.destination, 'keep'); fs.writeFileSync(sentinel, 'user content');
    assert.throws(() => createSourceBundle({...f, git}), /new directory/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'user content');
    assert.throws(() => createSourceBundle({...f, destination: path.join(f.root, 'absent', 'out'), git}), /ENOENT/);
    assert(!fs.existsSync(path.join(f.source, 'out')));
});

test('all relative paths must be portable, contained and unambiguous', t => {
    const f = fixture(t); f.write('index.ts');
    for (const name of ['../escape', '/absolute', 'D:/outside', 'a/../outside', 'a/./b', 'a//b', 'a\\b',
        'a:stream', 'a\nb', 'a\tb', 'trailing.', 'space ', 'CON.txt', 'x/NUL', 'x/*', '']) {
        assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['index.ts', name])}), /Unsafe relative path/);
        assert(!fs.existsSync(f.destination));
    }
    for (const names of [['index.ts', 'INDEX.ts'], ['App/one.ts', 'app/two.ts']])
        assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(names)}), /Case-colliding/);
});

test('Git symlinks, submodules and merge conflicts fail even when their paths are absent', t => {
    const f = fixture(t); f.write('index.ts');
    for (const entry of [{name: 'server', mode: '160000'}, {name: 'link', mode: '120000'}, {name: 'conflict', stage: '2'}]) {
        assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['index.ts', entry.name], [entry])}), /Unsupported Git type|Unmerged/);
        assert(!fs.existsSync(f.destination));
    }
    fs.mkdirSync(path.join(f.source, 'directory'));
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['directory'])}), /Unsupported source type/);
});

test('explicit parent gitlinks include dirty/new submodule sources with rooted exclusions and one pinned manifest', t => {
    const f = submoduleFixture(t);
    const kept = ['new.ts', 'src/data/catalogue.js', 'app/assets/style.css', 'assets/logo.svg', '.env.example'];
    const denied = ['data/export.json', 'src/images/raw.png', 'src/lua/raw.lua', 'src/map-data/input.json',
        'node_modules/pkg/code.js', '.git', '.env', '.cache/raw', 'wiki-data.config.json'];
    for (const name of [...kept, ...denied]) { f.write('server/' + name); f.childNames.push(name); }
    f.childNames.push('deleted.ts'); f.childStage.push({name: 'deleted.ts'});
    assert.throws(() => planSourceBundle({...f, submodules: []}), /Unsupported Git type/);
    const plan = planSourceBundle(f);
    assert.deepEqual(plan.submodules, ['server']); assert.deepEqual(plan.missing, ['server/deleted.ts']);
    assert.deepEqual(plan.excluded.map(file => file.path).sort(), denied.map(name => 'server/' + name).sort());
    const report = createSourceBundle(f), manifest = readManifest(report.destination);
    assert.deepEqual(manifest.submodules, ['server']);
    assert.equal(report.fileCount, 2 + kept.length);
    assert.equal(fs.readFileSync(path.join(report.sourceDirectory, 'server/api/status.ts'), 'utf8'), 'uncommitted server source');
    assert.equal(manifest.files.find(file => file.path === 'server/api/status.ts').sha256, digest('uncommitted server source'));
    assert.equal(verify(report).fileCount, report.fileCount);
    const second = createSourceBundle({...f, destination: f.destination + '-again'});
    assert.equal(second.manifestSha256, report.manifestSha256);
    assert(!fs.existsSync(path.join(report.sourceDirectory, 'server/data')));
});

test('allowlisting requires an exact parent-index gitlink, not a normal path, typo or nested selection', t => {
    const f = submoduleFixture(t);
    for (const submodules of [['index.ts'], ['server', 'absent'], ['Server'], ['server', 'server'],
        ['server', 'server/nested'], ['../outside'], ['data'], 'server']) {
        assert.throws(() => createSourceBundle({...f, submodules}), /gitlink|Unsupported Git type|submodule|Unsafe relative path/);
        assert(!fs.existsSync(f.destination));
    }
    f.parentStage.length = 0;
    assert.throws(() => createSourceBundle(f), /not a parent-index gitlink/);
    f.parentStage.push({name: 'server', mode: '100644'});
    assert.throws(() => createSourceBundle(f), /not a parent-index gitlink/);
    f.parentStage[0].mode = '120000';
    assert.throws(() => createSourceBundle(f), /Unsupported Git type/);
    f.parentStage[0] = {name: 'server', mode: '160000', stage: '2'};
    assert.throws(() => createSourceBundle(f), /Unmerged/);
});

test('allowed submodules must be checked out, link-free and independently rooted, never inherited from the parent', t => {
    const f = submoduleFixture(t), original = fs.lstatSync;
    const inherited = (directory, args) => directory === f.childRoot && args[0] === 'rev-parse'
        ? Buffer.from(f.source + '\n') : f.git(directory, args);
    assert.throws(() => createSourceBundle({...f, git: inherited}), /worktree root: server/);
    for (const kind of ['missing', 'link', 'file']) {
        t.mock.method(fs, 'lstatSync', (...args) => {
            if (args[0] === f.childRoot && kind === 'missing') throw Object.assign(new Error('missing fixture'), {code: 'ENOENT'});
            const stat = original(...args);
            if (args[0] === f.childRoot) {
                if (kind === 'link') stat.isSymbolicLink = () => true;
                if (kind === 'file') stat.isDirectory = () => false;
            }
            return stat;
        });
        assert.throws(() => createSourceBundle(f), /checked-out directory|Symlink/);
        t.mock.restoreAll(); assert(!fs.existsSync(f.destination));
    }
});

test('nested and other unselected submodules are never silently traversed', t => {
    const f = submoduleFixture(t);
    f.parentNames.push('other'); f.parentStage.push({name: 'other', mode: '160000'});
    assert.throws(() => createSourceBundle(f), /Unsupported Git type.*other/);
    f.parentNames.pop(); f.parentStage.pop();
    f.childNames.push('nested'); f.childStage.push({name: 'nested', mode: '160000'});
    assert.throws(() => createSourceBundle(f), /Unsupported Git type.*server\/nested/);
    assert(!fs.existsSync(f.destination));
});

test('prefixed file/path collisions are checked globally across parent and submodule', t => {
    for (const [name, error] of [['Server/parent.ts', /Case-colliding/], ['server/api/status.ts', /Colliding source paths/]]) {
        const f = submoduleFixture(t); f.parentNames.push(name); f.write(name);
        assert.throws(() => createSourceBundle(f), error); assert(!fs.existsSync(f.destination));
    }
});

test('total size and path limits apply to the combined repositories, not separately', t => {
    const f = submoduleFixture(t), original = fs.lstatSync;
    for (const name of ['root2.ts', 'root3.ts']) { f.write(name); f.parentNames.push(name); }
    f.write('server/child2.ts'); f.childNames.push('child2.ts');
    t.mock.method(fs, 'lstatSync', (...args) => {
        const stat = original(...args); if (stat.isFile()) stat.size = LIMITS.fileBytes; return stat;
    });
    assert.throws(() => createSourceBundle(f), /total size limit/); assert(!fs.existsSync(f.destination));
    t.mock.restoreAll();
    f.childNames.length = 0;
    for (let i = 0; i < LIMITS.files; i++) f.childNames.push(`small${i}.ts`);
    assert.throws(() => createSourceBundle(f), /Too many source paths/); assert(!fs.existsSync(f.destination));
});

test('changes inside an included submodule are rechecked before completing the snapshot', t => {
    const f = submoduleFixture(t); let enumerations = 0;
    const git = (directory, args) => {
        if (directory === f.childRoot && args.includes('--others') && ++enumerations === 2) {
            f.write('server/new.ts'); f.childNames.push('new.ts');
        }
        return f.git(directory, args);
    };
    assert.throws(() => createSourceBundle({...f, git}), /Source file set changed/);
    assert(!fs.existsSync(path.join(f.destination, 'manifest.json')));
});

test('verification applies child-root exclusions from the checksum-pinned submodule list', t => {
    const f = submoduleFixture(t), report = createSourceBundle(f), original = readManifest(report.destination);
    const filename = path.join(report.destination, 'manifest.json');
    for (const relative of ['data/export.json', 'src/lua/chunk.lua', '.env', 'node_modules/pkg/index.js']) {
        const changed = structuredClone(original); changed.files[1].path = 'server/' + relative;
        const bytes = JSON.stringify(changed); fs.writeFileSync(filename, bytes);
        assert.throws(() => verifySourceBundle({directory: report.destination, expectedManifestSha256: digest(bytes)}), /Prohibited manifest path/);
    }
});

test('CLI rejects incomplete submodule flags and never changes the pinned selection during verification', () => {
    assert.throws(() => main(['--plan', 'unused', '--include-submodule']), /requires a relative path/);
    assert.throws(() => main(['--include-submodule', '--plan', 'unused']), /requires a relative path/);
    assert.throws(() => main(['--verify', 'unused', '0'.repeat(64), '--include-submodule', 'server']), /pinned manifest/);
});

function directoryLink(t, target, link) {
    try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); return true; }
    catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('OS disallows link creation'); return false; } throw error; }
}
test('symlink/junction source files, source ancestors and destination ancestors are refused', t => {
    const f = fixture(t); f.write('index.ts');
    const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'secret.ts'), 'outside');
    const link = path.join(f.source, 'linked'); if (!directoryLink(t, outside, link)) return;
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['linked/secret.ts'])}), /Symlink/);
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['linked'])}), /Symlink/);
    assert.throws(() => createSourceBundle({...f, source: link, git: f.gitAdapter([])}), /Symlink/);
    const destLink = path.join(f.root, 'dest-link'); directoryLink(t, outside, destLink);
    assert.throws(() => createSourceBundle({...f, destination: path.join(destLink, 'new'), git: f.gitAdapter(['index.ts'])}), /Symlink/);
    assert(!fs.existsSync(f.destination)); assert(!fs.existsSync(path.join(outside, 'new')));
});

test('size caps fail before writing output, without allocating or copying large fixtures', t => {
    const f = fixture(t); const filename = f.write('index.ts'); const original = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (...args) => {
        const stat = original(...args);
        if (args[0] === filename) stat.size = LIMITS.fileBytes + 1;
        return stat;
    });
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['index.ts'])}), /file exceeds size limit/);
    assert(!fs.existsSync(f.destination));
    t.mock.restoreAll();
    const names = Array.from({length: 5}, (_, i) => `file${i}.ts`); for (const name of names) f.write(name);
    t.mock.method(fs, 'lstatSync', (...args) => {
        const stat = original(...args);
        if (names.some(name => args[0] === path.join(f.source, name))) stat.size = LIMITS.fileBytes;
        return stat;
    });
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(names)}), /total size limit/);
    assert(!fs.existsSync(f.destination));
});

test('Git failures, malformed listing and non-root inputs never produce a snapshot', t => {
    const f = fixture(t); f.write('index.ts'); const base = f.gitAdapter(['index.ts']);
    assert.throws(() => createSourceBundle({...f, git: () => { throw Error('fake Git failed'); }}), /fake Git failed/);
    for (const bytes of [Buffer.from('index.ts'), Buffer.from([0xff, 0])]) {
        const git = (source, args) => args[0] === 'ls-files' ? bytes : base(source, args);
        assert.throws(() => createSourceBundle({...f, git}), /Truncated|encoded data/);
    }
    const git = (source, args) => args[0] === 'rev-parse' ? Buffer.from(f.root + '\n') : base(source, args);
    assert.throws(() => createSourceBundle({...f, git}), /worktree root/);
    assert(!fs.existsSync(f.destination));
});

test('concurrent edits or additions abort without a completion manifest; partial outputs are retained', t => {
    for (const kind of ['edit', 'add']) {
        const f = fixture(t); f.write('index.ts'); const names = ['index.ts'], base = f.gitAdapter(names); let enumerations = 0;
        const git = (source, args) => {
            if (args.includes('--others') && ++enumerations === 2) {
                if (kind === 'edit') f.write('index.ts', 'changed while copying');
                else { f.write('new.ts'); names.push('new.ts'); }
            }
            return base(source, args);
        };
        assert.throws(() => createSourceBundle({...f, git}), /Source.*changed/);
        assert(fs.existsSync(path.join(f.destination, 'source', 'index.ts')));
        assert(!fs.existsSync(path.join(f.destination, 'manifest.json')));
        assert.throws(() => createSourceBundle({...f, git}), /new directory/);
    }
});

test('executable intent is recorded, and restored when the host supports Unix permissions', t => {
    const f = fixture(t); f.write('run.sh', '#!/bin/sh\n');
    if (process.platform !== 'win32') fs.chmodSync(path.join(f.source, 'run.sh'), 0o755);
    const report = createSourceBundle({...f, git: f.gitAdapter(['run.sh'], [{name: 'run.sh', mode: '100755'}])});
    assert.equal(readManifest(report.destination).files[0].executable, true);
    if (process.platform !== 'win32') assert(fs.statSync(path.join(report.sourceDirectory, 'run.sh')).mode & 0o111);
    verify(report);
    if (process.platform !== 'win32') {
        fs.chmodSync(path.join(f.source, 'run.sh'), 0o644);
        const plan = planSourceBundle({...f, git: f.gitAdapter(['run.sh'], [{name: 'run.sh', mode: '100755'}])});
        assert.equal(plan.files[0].executable, false); // Uncommitted mode changes win over the index.
    }
});

test('an edit during file reading is rejected before any completion manifest is written', t => {
    const f = fixture(t); const filename = f.write('index.ts', 'before');
    const original = fs.readSync; let changed = false;
    t.mock.method(fs, 'readSync', (...args) => {
        const count = original(...args);
        if (count && !changed) { changed = true; fs.writeFileSync(filename, 'longer during read'); }
        return count;
    });
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['index.ts'])}), /Source.*(grew|changed|shortened)/);
    assert(!fs.existsSync(path.join(f.destination, 'manifest.json')));
});

test('filesystem symlinks are rejected even if the index claims an ordinary file', t => {
    const f = fixture(t); const filename = f.write('index.ts'); const original = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (...args) => {
        const stat = original(...args); if (args[0] === filename) stat.isSymbolicLink = () => true; return stat;
    });
    assert.throws(() => createSourceBundle({...f, git: f.gitAdapter(['index.ts'], [{name: 'index.ts'}])}), /Symlink/);
    assert(!fs.existsSync(f.destination));
});

test('remote verification rejects corruption, missing or extra payload, and unpinned manifests', t => {
    const f = fixture(t); f.write('index.ts', 'original'); const git = f.gitAdapter(['index.ts']);
    const changes = [
        [report => fs.writeFileSync(path.join(report.sourceDirectory, 'index.ts'), 'modified'), /SHA-256 mismatch/],
        [report => fs.unlinkSync(path.join(report.sourceDirectory, 'index.ts')), /ENOENT/],
        [report => fs.writeFileSync(path.join(report.sourceDirectory, 'extra'), 'extra'), /Unexpected file/],
        [report => fs.mkdirSync(path.join(report.sourceDirectory, 'empty')), /Unexpected directory/],
        [report => fs.appendFileSync(path.join(report.destination, 'manifest.json'), ' '), /Manifest SHA-256 mismatch/],
        [report => fs.writeFileSync(path.join(report.destination, 'extra'), 'extra'), /Unexpected bundle/],
    ];
    for (const [i, [change, error]] of changes.entries()) {
        const report = createSourceBundle({...f, destination: f.destination + i, git}); change(report);
        assert.throws(() => verify(report), error);
    }
    assert.throws(() => verifySourceBundle({directory: f.destination}), /Expected manifest SHA-256/);
});

test('manifest paths and metadata are validated even with a matching supplied checksum', t => {
    const f = fixture(t); f.write('index.ts');
    const report = createSourceBundle({...f, git: f.gitAdapter(['index.ts'])}), original = readManifest(report.destination);
    const filename = path.join(report.destination, 'manifest.json');
    for (const change of [m => {m.files[0].path = '../outside';}, m => {m.files[0].path = '.env';},
        m => {m.files[0].bytes = -1;}, m => {m.totalBytes++;}, m => {m.files.push(m.files[0]);}]) {
        const changed = structuredClone(original); change(changed); const bytes = JSON.stringify(changed); fs.writeFileSync(filename, bytes);
        assert.throws(() => verifySourceBundle({directory: report.destination, expectedManifestSha256: digest(bytes)}));
    }
});

test('real Git enumeration and standalone CLI work without staging or committing anything', t => {
    const f = fixture(t);
    const init = spawnSync('git', ['init', '--quiet', f.source], {encoding: 'utf8', windowsHide: true});
    assert.equal(init.status, 0, init.stderr);
    f.write('.gitignore', 'ignored/\n.env\n'); f.write('index.ts', 'untracked source');
    f.write('ignored/large.dat', 'ignored'); f.write('.env', 'not copied');
    f.write('app/assets/style.css'); f.write('.env.example');
    const before = fs.readdirSync(path.join(f.source, '.git')).sort();
    const script = path.join(__dirname, 'source_bundle.cjs');
    const run = args => spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', windowsHide: true});
    const planned = run(['--plan', f.source]); assert.equal(planned.status, 0, planned.stderr);
    assert.equal(JSON.parse(planned.stdout).files.length, 4); assert(!fs.existsSync(f.destination));
    const made = run([f.source, f.destination]); assert.equal(made.status, 0, made.stderr);
    const report = JSON.parse(made.stdout); assert.equal(report.fileCount, 4);
    const checked = run(['--verify', f.destination, report.manifestSha256]); assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(fs.readdirSync(path.join(f.source, '.git')).sort(), before);
    assert(!fs.existsSync(path.join(f.source, '.git', 'index')));
    assert.throws(() => main(['--typo', f.source]), /Usage/);
});
