import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPreviewStorage } from '../ops/storage.mjs';

const diskA = '/sys/devices/controller/block/sda', diskB = '/sys/devices/controller/block/sdb';
const partA = diskA + '/sda1', partA2 = diskA + '/sda2';
const dm0 = '/sys/devices/virtual/block/dm-0', dm1 = '/sys/devices/virtual/block/dm-1';
const raid = '/sys/devices/virtual/block/md0', loop = '/sys/devices/virtual/block/loop0';
const missing = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
const nodes = new Map([
    ['/sys/dev/block/8:1', partA], ['/sys/dev/block/8:2', partA2], ['/sys/dev/block/8:16', diskB],
    ['/sys/dev/block/253:0', dm0], ['/sys/dev/block/253:1', dm1], ['/sys/dev/block/9:0', raid],
    ['/sys/dev/block/7:0', loop],
    [dm0 + '/slaves/sda1', partA], [dm1 + '/slaves/sda2', partA2],
    [raid + '/slaves/sda1', partA], [raid + '/slaves/sdb', diskB],
]);
const children = new Map([
    [diskA, []], [diskB, []], [dm0, ['sda1']], [dm1, ['sda2']], [raid, ['sda1','sdb']], [loop, []],
]);
function fixture(mounts) {
    return {
        async stat(target, flags) {
            if ([partA, partA2].some(part => target === part + '/partition')) return {};
            const record = mounts[target];
            if (!record) throw missing();
            const [major, minor] = record;
            assert.equal(flags.bigint, true);
            return { dev: (BigInt(major) << 8n) | BigInt(minor), isDirectory: () => true };
        },
        async realpath(target) {
            if (children.has(target)) return target;
            if (!nodes.has(target)) throw missing();
            return nodes.get(target);
        },
        async readdir(target) {
            assert(target.endsWith('/slaves'));
            const parent = target.slice(0,-'/slaves'.length);
            if (!children.has(parent)) throw missing();
            return children.get(parent);
        },
    };
}

test('new preview directories on a separate disk pass even when production uses LVM', async () => {
    await checkPreviewStorage('/preview/data', ['/a/data','/b/data'], fixture({
        '/preview': [8,16], '/a': [253,0], '/b': [253,1],
    }));
});

test('different LVM volumes or partitions of the same disk do not isolate production', async () => {
    for (const [a,b] of [[[253,0],[253,1]], [[8,1],[8,2]]]) {
        await assert.rejects(checkPreviewStorage('/preview/data', ['/prod/data'], fixture({
            '/preview': a, '/prod': b,
        })), /share a backing disk \(sda\)/);
    }
});

test('an index or staging submount and every RAID member are checked', async () => {
    for (const folder of ['data.search','data.publish/staging']) {
        await assert.rejects(checkPreviewStorage('/preview/data', ['/prod/data'], fixture({
            '/preview': [8,16], ['/preview/' + folder]: [8,1], '/prod': [253,0],
        })), /share a backing disk.*sda/);
    }
    await assert.rejects(checkPreviewStorage('/preview/data', ['/prod/data'], fixture({
        '/preview': [9,0], '/prod': [8,16],
    })), /share a backing disk.*sdb/);
});

test('unverifiable storage and identical directories fail closed', async () => {
    for (const record of [[0,42],[7,0]]) {
        await assert.rejects(checkPreviewStorage('/preview/data', ['/prod/data'], fixture({
            '/preview': record, '/prod': [8,16],
        })), /Cannot verify a local backing disk/);
    }
    await assert.rejects(checkPreviewStorage('/preview/data', ['/preview/./data'], fixture({})),
        /same data directory/);
});
