import { describe, expect, it } from 'vitest';
import { openDb } from './db/index.js';
import { deliveryError, WebhookService } from './services/webhooks.js';

describe('webhook delivery error', () => {
  it('a timeout to a tailnet address hints at Tailscale', () => {
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const msg = deliveryError(abort, 'http://100.64.0.10:8644/webhooks/eink');
    expect(msg).toContain('100.64.0.10:8644 did not respond within 10 s');
    expect(msg).toContain('Tailscale');
  });

  it('a connection error shows the code, a public address has no Tailscale hint', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    expect(deliveryError(err, 'https://hermes.example.com/webhooks/eink')).toBe('hermes.example.com: connection failed (ECONNREFUSED)');
  });

  it('an HTTP error says who answered: Cloudflare (tunnel, WAF) or Hermes', async () => {
    const reply = (status: number, body: string, headers: Record<string, string> = {}) => new WebhookService(openDb(':memory:'), () => new Date(), 'secret', null, (async () => new Response(body, { status, headers })) as typeof fetch);
    const cf = { server: 'cloudflare', 'cf-ray': '8a1b-VIE' };
    const send = (w: WebhookService) => w.deliver('https://hermes.example.com/webhooks/eink', 'd1', 'eink.ack', '{}');
    expect((await send(reply(502, '<!DOCTYPE html><title>Bad gateway</title>', cf))).error).toBe('HTTP 502 – Cloudflare: Hermes behind the tunnel is not responding (port 8644 / webhook adapter)');
    expect((await send(reply(403, '<html>you have been blocked</html>', cf))).error).toBe('HTTP 403 – Cloudflare WAF blocked the request');
    expect((await send(reply(401, '{"error":"Invalid signature"}'))).error).toBe('HTTP 401 – {"error":"Invalid signature"}');
    expect((await send(reply(500, '<html>oops</html>'))).error).toBe('HTTP 500');
    // 502 from Hermes (JSON through the tunnel) = the adapter did not deliver further, not a tunnel error
    expect((await send(reply(502, '{"error":"Delivery failed"}', cf))).error).toBe('HTTP 502 – {"error":"Delivery failed"} (Hermes did not deliver the message further – check that the subscription\'s target platform is connected in Hermes)');
    expect(await send(reply(200, 'ok'))).toMatchObject({ ok: true, error: null });
  });
});
