import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { repos } from './model.mjs';

// The only effect of an authenticated notification is an early reconciliation.
// Never use a command, deployment target, ref or run ID from a webhook.
export function promotionHook(secret, wake) {
    assert(typeof secret === 'string' && secret.length >= 32, 'Use a high entropy webhook secret');
    const deliveries = new Set();
    return createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
        const reply = status => { res.writeHead(status); res.end(); };
        if (req.url !== '/hooks/wiki-release' || req.method !== 'POST') return reply(404);
        const signature = req.headers['x-hub-signature-256'];
        const delivery = req.headers['x-github-delivery'];
        if (!/^sha256=[a-f0-9]{64}$/.test(signature) || !/^[a-f0-9-]{36}$/i.test(delivery)) return reply(401);
        try {
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                if ((size += chunk.length) > 1024 * 1024) return reply(413);
                chunks.push(chunk);
            }
            const body = Buffer.concat(chunks);
            const expected = createHmac('sha256', secret).update(body).digest();
            if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return reply(401);
            const event = req.headers['x-github-event'];
            if (event === 'ping') return reply(204);
            const payload = JSON.parse(body);
            const run = payload.workflow_run;
            if (event !== 'workflow_run' || payload.repository?.full_name !== repos['wiki-data'] ||
                payload.action !== 'completed' || run?.event !== 'push' || run.head_branch !== 'main' ||
                run.path !== '.github/workflows/release-gate.yml' || run.conclusion !== 'success' ||
                deliveries.has(delivery)) return reply(204);
            deliveries.add(delivery);
            if (deliveries.size > 1024) deliveries.delete(deliveries.values().next().value);
            reply(202);
            wake();
        } catch { if (!res.headersSent) reply(400); }
    });
}
