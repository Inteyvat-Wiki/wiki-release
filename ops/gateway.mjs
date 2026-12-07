import assert from 'node:assert/strict';
import http from 'node:http';
import { readJson, sha, positive } from '../lib/model.mjs';

const [file, listen, a, b] = process.argv.slice(2);
const ports = { a: Number(a), b: Number(b) };
assert([Number(listen), ports.a, ports.b].every(p => positive(p) && p < 65536)
    && new Set([Number(listen), ports.a, ports.b]).size === 3);
const hop = ['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];
function clean(headers) {
    const blocked = new Set([...hop, ...String(headers.connection || '').toLowerCase().split(',').map(v => v.trim())]);
    return Object.fromEntries(Object.entries(headers).filter(([key]) => !blocked.has(key.toLowerCase())));
}
http.createServer(async (req, res) => {
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405).end(); return; }
    try {
        const route = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        if (/^\/api\/admin(?:\/|$)/i.test(route)) { res.writeHead(404).end(); return; }
        const active = await readJson(file, 4096);
        assert(Object.hasOwn(ports, active.slot) && sha(active.candidate) && sha(active.release));
        const headers = clean(req.headers); delete headers.authorization;
        const upstream = http.request({ hostname:'127.0.0.1', port:ports[active.slot], method:req.method,
            path:new URL(req.url, 'http://127.0.0.1').pathname + new URL(req.url, 'http://127.0.0.1').search, headers,
            timeout:120_000 }, response => {
            res.writeHead(response.statusCode, clean(response.headers));
            response.on('error', () => res.destroy()); response.pipe(res);
        });
        upstream.on('timeout', () => upstream.destroy());
        upstream.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
        res.on('close', () => upstream.destroy());
        upstream.end();
    } catch { res.writeHead(503).end(); }
}).listen(Number(listen), '127.0.0.1');
