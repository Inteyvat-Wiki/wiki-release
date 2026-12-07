'use strict';
// Working-tree bytes, not HEAD/index blobs. No dependencies, git writes or tar.
// Path exclusions are a guardrail, not a secret scanner. Review --plan first.
// manifest.json is written last. Failed partial outputs are retained, never
// reused, and must not be deployed. Verify against the returned checksum.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const LIMITS = Object.freeze({fileBytes: 64 * 1024 ** 2, totalBytes: 256 * 1024 ** 2, files: 100000});
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const within = (root, file) => { const rel = path.relative(root, file); return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)); };

function safeRelative(value) {
    assert(typeof value === 'string' && value.length > 0 && !/[\\\x00-\x1f\x7f<>:"|?*]/.test(value), 'Unsafe relative path');
    assert(value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part)
        && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), 'Unsafe relative path');
    return value;
}
function excludedReason(value) {
    const lower = value.toLowerCase(), parts = lower.split('/'), name = parts.at(-1);
    if (parts.some(part => ['.git', 'node_modules', '.cache', 'tmp', '.tmp', '.work', '.npm', '.npm-cache',
        '.output', '.nuxt', '.nitro', '.next', '.data', '.ssh', '.aws', '.codex', '.idea', '.fleet', '.vscode', '.secrets'].includes(part))) return 'private or generated directory';
    // Root export data is not src/data/*.js; project assets and app/assets are NOT excluded.
    if (parts[0] === 'data' || /^(src\/(images|lua|map-data))\//.test(lower)
        || parts.some(part => ['excelbinoutput', 'binoutput', 'textmap', 'genshin_data'].includes(part))
        || /\.(blk|bundle|unity3d|luac|ress)$/i.test(name)) return 'game input or generated data';
    const example = /(?:^|[._-])(example|sample|template)(?:[._-]|$)/.test(name);
    if ((name === '.env' || name.startsWith('.env.')) && !example) return 'environment secrets';
    if (['.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '.gitconfig', '.git-credentials', 'id_rsa', 'id_ed25519'].includes(name)
        || !example && (/^wiki-data\.config\./.test(name) || /(?:^|\.)(local|private|credentials|secrets)(?:\.|$)/.test(name)
            || /\.(pem|key|p12|pfx)$/.test(name))) return 'local/private configuration';
    return null;
}
function noLinks(absolute, allowMissing = false) {
    const parsed = path.parse(absolute);
    let cursor = parsed.root;
    const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (let index = 0; index < parts.length; index++) {
        cursor = path.join(cursor, parts[index]);
        let stat;
        try { stat = fs.lstatSync(cursor); }
        catch (error) { if (allowMissing && error.code === 'ENOENT') return null; throw error; }
        assert(!stat.isSymbolicLink(), `Symlink/junction is unsupported: ${cursor}`);
        assert(index === parts.length - 1 || stat.isDirectory(), `Non-directory ancestor: ${cursor}`);
        if (index === parts.length - 1) return stat;
    }
    return fs.lstatSync(absolute);
}
function gitRead(source, args) {
    const env = {...process.env, GIT_OPTIONAL_LOCKS: '0'};
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
    const result = spawnSync('git', ['-C', source, ...args], {env, shell: false, windowsHide: true,
        timeout: 30000, maxBuffer: 32 * 1024 ** 2});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Git source enumeration failed');
    return result.stdout;
}
function decode(bytes) { return new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
function records(bytes) {
    const text = decode(bytes);
    assert(text === '' || text.endsWith('\0'), 'Truncated Git file listing');
    return text === '' ? [] : text.slice(0, -1).split('\0');
}
function sameStat(a, b) {
    return ['size', 'mtimeMs', 'ctimeMs', 'ino', 'dev', 'mode'].every(key => a[key] === b[key]);
}
function selectedSubmodules(value) {
    assert(Array.isArray(value), 'submodules must be an explicit array');
    const names = value.map(safeRelative).sort();
    for (const [index, name] of names.entries()) {
        assert(!excludedReason(name) && !excludedReason(name + '/source'), `Prohibited submodule path: ${name}`);
        for (const other of names.slice(0, index)) {
            const a = name.toLowerCase(), b = other.toLowerCase();
            assert(a !== b && !a.startsWith(b + '/') && !b.startsWith(a + '/'), 'Duplicate or nested submodule selection');
        }
    }
    return names;
}
function registerPath(seen, name, kind = 'file') {
    const parts = name.split('/');
    for (let count = 1; count <= parts.length; count++) {
        const prefix = parts.slice(0, count).join('/'), key = prefix.toLowerCase();
        const type = count === parts.length ? kind : 'directory', previous = seen.get(key);
        assert(!previous || previous.path === prefix, `Case-colliding source paths: ${name}`);
        assert(!previous || previous.type === type && type === 'directory', `Colliding source paths: ${name}`);
        seen.set(key, {path: prefix, type});
    }
}

function planSourceBundle({source, git = gitRead, submodules = []} = {}) {
    assert(typeof source === 'string' && source, 'Source directory required');
    source = path.resolve(source);
    submodules = selectedSubmodules(submodules);
    const files = [], excluded = [], missing = [], seen = new Map();
    // Only direct gitlinks from the parent index can add a repository here.
    const repositories = [{directory: source, prefix: ''}];
    let totalBytes = 0, totalPaths = 0;
    for (const {directory, prefix} of repositories) {
        const rootStat = noLinks(directory, true);
        assert(rootStat?.isDirectory(), `Source/submodule must be a checked-out directory: ${prefix || source}`);
        const top = decode(git(directory, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
        assert.equal(pathKey(fs.realpathSync(top)), pathKey(fs.realpathSync(directory)), `Source must be the Git worktree root: ${prefix || source}`);
        const names = [...new Set(records(git(directory, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])))].sort();
        totalPaths += names.length;
        assert(totalPaths <= LIMITS.files, 'Too many source paths');
        const executable = new Set(), gitlinks = new Set();
        for (const record of records(git(directory, ['ls-files', '--stage', '-z']))) {
            const match = /^([0-7]{6}) [a-f0-9]+ ([0-3])\t(.+)$/s.exec(record);
            assert(match, 'Invalid Git index entry');
            const [, mode, stage, name] = match; safeRelative(name);
            assert.equal(stage, '0', `Unmerged Git entry: ${prefix + name}`);
            if (mode === '160000' && !prefix && submodules.includes(name)) gitlinks.add(name);
            else assert(mode === '100644' || mode === '100755', `Unsupported Git type (symlink/submodule): ${prefix + name}`);
            if (mode === '100755') executable.add(name);
        }
        if (!prefix) for (const name of submodules) {
            assert(gitlinks.has(name), `Requested submodule is not a parent-index gitlink: ${name}`);
            assert(names.includes(name), `Git file set changed during enumeration: ${name}`);
            repositories.push({directory: path.join(source, ...name.split('/')), prefix: name + '/'});
        }
        for (const name of names) {
            safeRelative(name);
            const fullName = prefix + name;
            registerPath(seen, fullName, gitlinks.has(name) ? 'directory' : 'file');
            if (gitlinks.has(name)) continue;
            // Apply exclusions at EACH repository root, as well as the final path.
            const reason = excludedReason(name) || excludedReason(fullName);
            if (reason) { excluded.push({path: fullName, reason}); continue; }
            const stat = noLinks(path.join(directory, ...name.split('/')), true);
            if (!stat) { missing.push(fullName); continue; }
            assert(stat.isFile(), `Unsupported source type (regular files only): ${fullName}`);
            assert(Number.isSafeInteger(stat.size) && stat.size <= LIMITS.fileBytes, `Source file exceeds size limit: ${fullName}`);
            totalBytes += stat.size;
            assert(totalBytes <= LIMITS.totalBytes, 'Source snapshot exceeds total size limit');
            files.push({path: fullName, bytes: stat.size, executable: process.platform === 'win32' ? executable.has(name) : !!(stat.mode & 0o111), stat});
        }
    }
    assert(files.length > 0, 'No eligible source files');
    const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    files.sort(byPath); excluded.sort(byPath); missing.sort();
    return {source, submodules, files, totalBytes, excluded, missing};
}

function readFileChecked(filename, expected, consume) {
    const before = noLinks(filename);
    assert(before.isFile(), 'Regular source file required');
    if (expected) assert(sameStat(before, expected), `Source changed during snapshot: ${filename}`);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
        assert(sameStat(before, fs.fstatSync(fd)), 'Source changed while opening');
        const digest = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
        let bytes = 0, size;
        while ((size = fs.readSync(fd, buffer, 0, buffer.length, null))) {
            bytes += size; assert(bytes <= before.size, 'Source grew during snapshot');
            const chunk = buffer.subarray(0, size); digest.update(chunk); if (consume) consume(chunk);
        }
        assert.equal(bytes, before.size, 'Source shortened during snapshot');
        assert(sameStat(before, fs.fstatSync(fd)) && sameStat(before, noLinks(filename)), 'Source changed during snapshot');
        return {bytes, sha256: digest.digest('hex')};
    } finally { fs.closeSync(fd); }
}

function createSourceBundle({source, destination, git = gitRead, submodules = []} = {}) {
    assert(typeof destination === 'string' && destination, 'New destination required');
    destination = path.resolve(destination);
    const existing = noLinks(destination, true);
    assert(!existing, 'Destination must be a new directory');
    assert(noLinks(path.dirname(destination)).isDirectory(), 'Destination parent must exist');
    const plan = planSourceBundle({source, git, submodules});
    assert(!within(plan.source, destination) && !within(destination, plan.source), 'Destination must be outside source');
    fs.mkdirSync(destination); // Exclusive: never merge, replace or clean up existing contents.
    const sourceDirectory = path.join(destination, 'source'); fs.mkdirSync(sourceDirectory);
    const files = [];
    for (const file of plan.files) {
        const target = path.join(sourceDirectory, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), {recursive: true});
        noLinks(path.dirname(target));
        const fd = fs.openSync(target, 'wx', 0o600);
        let identity;
        try { identity = readFileChecked(path.join(plan.source, ...file.path.split('/')), file.stat, chunk => fs.writeFileSync(fd, chunk)); }
        finally { fs.closeSync(fd); }
        fs.chmodSync(target, file.executable ? 0o755 : 0o644);
        files.push({path: file.path, ...identity, executable: file.executable});
    }
    const after = planSourceBundle({source: plan.source, git, submodules: plan.submodules});
    assert.equal(after.files.length, plan.files.length, 'Source file set changed during snapshot');
    for (let i = 0; i < plan.files.length; i++) {
        const a = plan.files[i], b = after.files[i];
        assert(a.path === b.path && a.executable === b.executable && sameStat(a.stat, b.stat), 'Source changed during snapshot');
    }
    // No absolute paths or timestamps: identical inputs produce identical manifests.
    const manifest = {schema: 1, kind: 'source-bundle', ...(plan.submodules.length ? {submodules: plan.submodules} : {}), totalBytes: plan.totalBytes, files};
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    assert(bytes.length <= 32 * 1024 ** 2, 'Manifest exceeds size limit');
    fs.writeFileSync(path.join(destination, 'manifest.json'), bytes, {flag: 'wx', mode: 0o644});
    return {destination, sourceDirectory, manifestSha256: hash(bytes), fileCount: files.length,
        totalBytes: plan.totalBytes, submodules: plan.submodules, excluded: plan.excluded, missing: plan.missing};
}

function verifySourceBundle({directory, expectedManifestSha256} = {}) {
    assert(typeof directory === 'string' && directory, 'Bundle directory required');
    assert(/^[a-f0-9]{64}$/.test(expectedManifestSha256), 'Expected manifest SHA-256 required');
    directory = path.resolve(directory);
    assert(noLinks(directory).isDirectory(), 'Bundle must be a directory');
    assert.deepEqual(fs.readdirSync(directory).sort(), ['manifest.json', 'source'], 'Unexpected bundle contents');
    const manifestPath = path.join(directory, 'manifest.json'), stat = noLinks(manifestPath);
    assert(stat.isFile() && stat.size <= 32 * 1024 ** 2, 'Invalid manifest file');
    const chunks = []; const identity = readFileChecked(manifestPath, stat, chunk => chunks.push(Buffer.from(chunk)));
    assert.equal(identity.sha256, expectedManifestSha256, 'Manifest SHA-256 mismatch');
    const manifest = JSON.parse(decode(Buffer.concat(chunks)));
    assert(manifest.schema === 1 && manifest.kind === 'source-bundle' && Array.isArray(manifest.files)
        && manifest.files.length > 0 && manifest.files.length <= LIMITS.files, 'Invalid source manifest');
    const sourceDirectory = path.join(directory, 'source');
    assert(noLinks(sourceDirectory).isDirectory(), 'Source payload must be a directory');
    const submodules = selectedSubmodules(manifest.submodules === undefined ? [] : manifest.submodules);
    const expectedFiles = new Set(), expectedDirectories = new Set(['']), seen = new Map();
    for (const name of submodules) registerPath(seen, name, 'directory');
    let totalBytes = 0, previous = '';
    for (const file of manifest.files) {
        safeRelative(file.path); registerPath(seen, file.path);
        const submodule = submodules.find(name => file.path.startsWith(name + '/'));
        const relative = submodule ? file.path.slice(submodule.length + 1) : file.path;
        assert(!excludedReason(file.path) && !excludedReason(relative), 'Prohibited manifest path');
        assert(file.path > previous, 'Unsorted or duplicate manifest path');
        previous = file.path;
        assert(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= LIMITS.fileBytes
            && /^[a-f0-9]{64}$/.test(file.sha256) && typeof file.executable === 'boolean', 'Invalid manifest file metadata');
        totalBytes += file.bytes; assert(totalBytes <= LIMITS.totalBytes, 'Snapshot exceeds size limit');
        expectedFiles.add(file.path);
        for (let parent = path.posix.dirname(file.path); parent !== '.'; parent = path.posix.dirname(parent)) expectedDirectories.add(parent);
        const filename = path.join(sourceDirectory, ...file.path.split('/')), current = noLinks(filename);
        assert(current.isFile() && current.size === file.bytes, `File size/type mismatch: ${file.path}`);
        assert.equal(readFileChecked(filename, current).sha256, file.sha256, `File SHA-256 mismatch: ${file.path}`);
        if (process.platform !== 'win32') assert.equal(!!(current.mode & 0o111), file.executable, `Executable mode mismatch: ${file.path}`);
    }
    assert.equal(totalBytes, manifest.totalBytes, 'Manifest total mismatch');
    function walk(relative = '') {
        for (const entry of fs.readdirSync(path.join(sourceDirectory, relative), {withFileTypes: true})) {
            const name = relative ? relative + '/' + entry.name : entry.name; safeRelative(name);
            assert(!entry.isSymbolicLink(), 'Unexpected symlink in snapshot');
            if (entry.isDirectory()) { assert(expectedDirectories.has(name), `Unexpected directory: ${name}`); walk(name); }
            else assert(entry.isFile() && expectedFiles.has(name), `Unexpected file/type: ${name}`);
        }
    }
    walk();
    return {manifestSha256: expectedManifestSha256, fileCount: manifest.files.length, totalBytes};
}

function main(args = process.argv.slice(2)) {
    const positional = [], submodules = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--include-submodule') {
            assert(args[i + 1] && !args[i + 1].startsWith('--'), '--include-submodule requires a relative path');
            submodules.push(args[++i]);
        } else positional.push(args[i]);
    }
    args = positional;
    let report;
    if (args.length === 2 && args[0] === '--plan') {
        const plan = planSourceBundle({source: args[1], submodules});
        report = {...plan, files: plan.files.map(({stat, ...file}) => file)};
    } else if (args.length === 3 && args[0] === '--verify') {
        assert(submodules.length === 0, 'Verification reads submodule roots from the pinned manifest');
        report = verifySourceBundle({directory: args[1], expectedManifestSha256: args[2]});
    } else {
        assert(args.length === 2 && !args[0].startsWith('--'),
            'Usage: source_bundle.cjs SOURCE NEW_DEST [--include-submodule PATH] | --plan SOURCE [--include-submodule PATH] | --verify BUNDLE EXPECTED_MANIFEST_SHA256');
        report = createSourceBundle({source: args[0], destination: args[1], submodules});
    }
    console.log(JSON.stringify(report)); return report;
}
module.exports = {LIMITS, planSourceBundle, createSourceBundle, verifySourceBundle, main};
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
