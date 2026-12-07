import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { hash, sha } from './model.mjs';
import { checkManifest, magic, maxManifestBytes } from './site.mjs';

export async function writeBundle(destination, plan) {
    // Stage alongside the target; a hard link creates the final name without overwriting.
    const staging = destination + '.' + randomUUID() + '.partial';
    const handle = await fs.open(staging, 'wx', 0o600);
    try {
        await pipeline(Readable.from(plan.stream()), handle.createWriteStream());
        await fs.link(staging, destination);
    } finally {
        await handle.close();
        await fs.unlink(staging);
    }
}

export async function openBundle(filename, expected) {
    assert(sha(expected), 'Expected release SHA-256 is required');
    const before = await fs.lstat(filename);
    assert(before.isFile(), 'Regular offline bundle required');
    const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const unchanged = async () => {
        const after = await file.stat();
        assert(after.isFile() && ['dev', 'ino', 'size', 'ctimeMs', 'mtimeMs'].every(key => after[key] === before[key]), 'Offline bundle changed');
    };
    try {
        await unchanged();
        async function read(position, length) {
            assert(length <= before.size - position, 'Truncated offline bundle');
            const bytes = Buffer.allocUnsafe(length);
            for (let n = 0; n < length;) {
                const result = await file.read(bytes, n, length - n, position + n);
                assert(result.bytesRead > 0, 'Truncated offline bundle');
                n += result.bytesRead;
            }
            return bytes;
        }
        const header = await read(0, magic.length + 4);
        assert(header.subarray(0, magic.length).equals(magic), 'Invalid offline bundle magic');
        const manifestBytes = header.readUInt32BE(magic.length);
        assert(manifestBytes > 0 && manifestBytes <= maxManifestBytes, 'Invalid offline manifest length');
        const encoded = await read(header.length, manifestBytes);
        const releaseId = hash(encoded);
        assert.equal(releaseId, expected, 'Offline bundle does not match the expected release');
        let manifest;
        try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded)); }
        catch { throw new Error('Invalid offline JSON manifest'); }
        checkManifest(manifest);
        const payloadStart = header.length + manifestBytes;
        assert.equal(before.size, payloadStart + manifest.totalBytes + 32, 'Offline bundle length mismatch');
        async function* payload() {
            let position = payloadStart;
            for (const row of manifest.files) {
                const digest = createHash('sha256');
                for (let remaining = row.size; remaining > 0;) {
                    const bytes = await read(position, Math.min(remaining, 1024 * 1024));
                    position += bytes.length;
                    remaining -= bytes.length;
                    digest.update(bytes);
                    yield bytes;
                }
                assert.equal(digest.digest('hex'), row.sha256, 'Offline bundle file checksum mismatch');
            }
            const trailer = await read(position, 32);
            assert.equal(trailer.toString('hex'), releaseId, 'Invalid offline bundle trailer');
            await unchanged();
            yield trailer;
        }
        // Reject corrupt/mismatched offline media before even opening an HTTP connection.
        for await (const chunk of payload()) void chunk;
        return { manifest, releaseId, manifestBytes, size: before.size, close: () => file.close(), async *stream() {
            await unchanged();
            yield header; yield encoded;
            yield* payload();
        } };
    } catch (error) { await file.close(); throw error; }
}
