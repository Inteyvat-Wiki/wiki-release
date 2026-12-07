import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { posix as path } from 'node:path';

const dataDirectories = base => [base + '.publish', base + '.publish/staging', base + '.publish/releases', base + '.search'];

async function mountDevice(target, io) {
    let current = target;
    while (true) {
        try {
            const stat = await io.stat(current, { bigint: true });
            assert(stat.isDirectory(), 'Expected a data directory: ' + current);
            // Linux gnu_dev_major/minor, including high bits of dev_t.
            const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & 0xfffff000n);
            const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & 0xffffff00n);
            return major + ':' + minor;
        } catch (error) {
            if (error.code !== 'ENOENT' || current === '/') throw error;
            // .publish and .search may not exist on the first deployment.
            current = path.dirname(current);
        }
    }
}

async function backingDevices(device, io) {
    const node = await io.realpath(device);
    const partition = await io.stat(path.join(node, 'partition')).then(() => true, error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
    });
    if (partition) return backingDevices(path.dirname(node), io);
    // Linux partitions need not expose a slaves directory; their parent did
    // the layering. Whole LVM/RAID devices have slaves that we must all check.
    const children = await io.readdir(path.join(node, 'slaves'));
    if (children.length) {
        const disks = await Promise.all(children.map(child => backingDevices(path.join(node, 'slaves', child), io)));
        return new Set(disks.flatMap(disks => [...disks]));
    }
    // Partitions of one disk, including those used by different LVM volumes,
    // still contend on the same disk. A leaf virtual block device (e.g. loop)
    // has no inspectable physical backing via sysfs, so don't approve it.
    assert(!node.includes('/virtual/block/'), 'Unverifiable virtual block device: ' + path.basename(node));
    return new Set([node]);
}

export async function checkPreviewStorage(previewDataRoot, productionDataRoots, io = fs) {
    assert(Array.isArray(productionDataRoots) && productionDataRoots.length, 'Name at least one production data root');
    assert([previewDataRoot, ...productionDataRoots].every(p => typeof p === 'string' && path.isAbsolute(p)), 'Expected absolute data roots');
    async function inspect(target) {
        try {
            return await backingDevices('/sys/dev/block/' + await mountDevice(target, io), io);
        } catch (cause) {
            throw new Error('Cannot verify a local backing disk for ' + target, { cause });
        }
    }
    const preview = dataDirectories(previewDataRoot).map(path.normalize);
    const production = productionDataRoots.flatMap(dataDirectories).map(path.normalize);
    for (const dir of production) assert(!preview.includes(dir), 'Preview and production use the same data directory: ' + dir);
    const entries = new Map(await Promise.all([...new Set([...preview, ...production])].map(async dir => [dir, await inspect(dir)])));
    for (const dir of preview) for (const protectedDir of production) {
        const shared = [...entries.get(dir)].filter(dev => entries.get(protectedDir).has(dev));
        assert(!shared.length, 'Preview and production share a backing disk (' + shared.map(dev => path.basename(dev)).join(', ')
            + '): ' + dir + ' and ' + protectedDir + '; mount a dedicated disk for preview data and search before staging');
    }
}
