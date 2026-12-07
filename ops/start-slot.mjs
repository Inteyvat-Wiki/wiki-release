import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, sha, positive } from '../lib/model.mjs';
const descriptor = await readJson(process.argv[2]);
assert(descriptor.schema === 1 && sha(descriptor.candidate) && path.isAbsolute(descriptor.app)
    && path.isAbsolute(descriptor.dataRoot) && positive(descriptor.port) && descriptor.port < 65536);
const { pathToFileURL } = await import('node:url');
Object.assign(process.env, { NODE_ENV: 'production', NITRO_HOST: '127.0.0.1',
    NITRO_PORT: String(descriptor.port), WIKI_DATA_ROOT: descriptor.dataRoot });
process.chdir(descriptor.app);
await import(pathToFileURL(path.join(descriptor.app, '.output/server/index.mjs')).href);
