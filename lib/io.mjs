import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function credential(name) {
    const value = process.env[name];
    assert(typeof value === 'string' && value.length > 0 && !/[\r\n]/.test(value), 'Missing or invalid environment credential: ' + name);
    return value;
}
export function buildEnvironment(extra = {}) {
    const allow = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','TMPDIR','HOME','USERPROFILE',
        'APPDATA','LOCALAPPDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','SYSTEMDRIVE','LANG','LC_ALL',
        'TZ','LD_LIBRARY_PATH','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR']);
    return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => allow.has(k.toUpperCase()))),
        GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', ...extra };
}
export async function command(executable, args, options = {}) {
    const { cwd, env = buildEnvironment(), capture = false, output, input, timeout = 30 * 60 * 1000, label = executable } = options;
    const child = spawn(executable, args, { cwd, env, windowsHide: true, shell: false,
        stdio: [input === undefined ? 'ignore' : 'pipe', output || capture ? 'pipe' : 'inherit', capture || output ? 'pipe' : 'inherit'] });
    const out = [], err = [];
    let bytes = 0;
    if (capture) child.stdout.on('data', value => {
        bytes += value.length;
        if (bytes <= 16 * 1024 * 1024) out.push(value); else child.kill();
    });
    child.stderr?.on('data', value => { if (err.length < 128) err.push(value.subarray(0, 8192)); });
    const status = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const writing = output ? pipeline(child.stdout, createWriteStream(output, { flags: 'wx', mode: 0o600 })) : Promise.resolve();
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin.end(input);
    const timer = setTimeout(() => child.kill(), timeout);
    try {
        const [{ code, signal }] = await Promise.all([status, writing]);
        if (code !== 0) {
            const error = new Error(label + ' failed (' + (signal || code) + ')');
            error.stderr = Buffer.concat(err).toString('utf8');
            throw error;
        }
        return { stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') };
    } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill(); }
}
export async function download(response, destination) {
    assert(response.ok && response.body, 'Download failed: HTTP ' + response.status);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
}
export async function poll(fn, { timeoutMs, intervalMs, label }) {
    const start = Date.now();
    do {
        const result = await fn();
        if (result !== undefined && result !== false) return result;
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) break;
        await sleep(Math.min(remaining, intervalMs));
    } while (Date.now() - start < timeoutMs);
    throw new Error('Timed out waiting for ' + label);
}
export async function exactLock(directory, label, fn) {
    const lock = directory + '/' + label + '.lock';
    await fs.mkdir(lock);
    try { return await fn(); }
    finally { await fs.rmdir(lock); }
}
