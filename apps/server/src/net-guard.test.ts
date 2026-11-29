import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { openDb } from './db/index.js';
import { ImageStore, imageDimensions } from './services/images.js';
import { embeddedV4, isLinkLocalOrMeta, isNonPublicAddress, NetGuardError, safeFetch } from './services/net-guard.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lookup = async (host: string) => [{ address: host === 'lan.example' ? '192.168.1.10' : host === 'meta.example' ? '169.254.169.254' : '93.184.216.34' }];

describe('net-guard: addresses', () => {
  it('IPv4-mapped IPv6 in short and hex form', () => {
    expect(embeddedV4('::ffff:a9fe:a9fe')).toBe('169.254.169.254');
    expect(embeddedV4('[::ffff:127.0.0.1]')).toBe('127.0.0.1');
    expect(embeddedV4('::7f00:1')).toBe('127.0.0.1');
    expect(embeddedV4('0:0:0:0:0:ffff:c0a8:101')).toBe('192.168.1.1');
    expect(embeddedV4('2001:db8::1')).toBeNull();
    expect(isLinkLocalOrMeta('::ffff:a9fe:a9fe')).toBe(true);
    expect(isLinkLocalOrMeta('192.168.1.1')).toBe(false);
  });

  it('public policy: LAN, loopback, Tailscale, ULA and mapped are blocked', () => {
    for (const a of ['127.0.0.1', '10.0.0.5', '192.168.50.5', '172.20.0.2', '100.100.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:7f00:1', '::ffff:c0a8:101'])
      expect(isNonPublicAddress(a), a).toBe(true);
    for (const a of ['93.184.216.34', '2606:4700::1111', '1.1.1.1']) expect(isNonPublicAddress(a), a).toBe(false);
  });
});

describe('net-guard: safeFetch', () => {
  it('a redirect into the LAN is stopped, the key is not sent to another origin', async () => {
    const seen: { url: string; key: string | null }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, key: new Headers(init?.headers).get('x-api-key') });
      if (url.startsWith('https://a.example/')) return new Response(null, { status: 302, headers: { location: 'https://b.example/x' } });
      if (url.startsWith('https://b.example/')) return new Response(null, { status: 302, headers: { location: 'https://lan.example/secret' } });
      return new Response('ok');
    }) as typeof fetch;
    await expect(safeFetch('https://a.example/img', { fetchFn, lookup, policy: 'public', maxBytes: 1000, timeoutMs: 1000, headers: { 'X-API-Key': 'k' }, sensitiveHeaders: ['X-API-Key'] })).rejects.toMatchObject({ code: 'blocked' });
    expect(seen.map((s) => s.url)).toEqual(['https://a.example/img', 'https://b.example/x']);
    expect(seen[1]!.key).toBeNull();
  });

  it('size limit even without Content-Length, hex IPv6 literal blocked', async () => {
    const big = (async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(4096)) }))) as unknown as typeof fetch;
    await expect(safeFetch('https://pub.example/x', { fetchFn: big, lookup, policy: 'public', maxBytes: 10_000, timeoutMs: 1000 })).rejects.toMatchObject({ code: 'too_big' });
    const never = (async () => {
      throw new Error('should not be called');
    }) as unknown as typeof fetch;
    await expect(safeFetch('http://[::ffff:169.254.169.254]/latest', { fetchFn: never, lookup, policy: 'lan', maxBytes: 10, timeoutMs: 1000 })).rejects.toBeInstanceOf(NetGuardError);
    await expect(safeFetch('http://meta.example/latest', { fetchFn: never, lookup, policy: 'lan', maxBytes: 10, timeoutMs: 1000 })).rejects.toMatchObject({ code: 'blocked' });
  });
});

describe('images: decompression bomb', () => {
  it('dimensions from the header; a 20000 × 20000 PNG is refused before decoding', async () => {
    const png = new PNG({ width: 3, height: 2 });
    expect(imageDimensions(PNG.sync.write(png))).toEqual({ width: 3, height: 2 });
    // PNG header with huge dimensions (no body needed – it is refused earlier)
    const head = Buffer.from(PNG.sync.write(new PNG({ width: 1, height: 1 })));
    head.writeUInt32BE(20000, 16);
    head.writeUInt32BE(20000, 20);
    const store = new ImageStore(openDb(':memory:'), mkdtempSync(join(tmpdir(), 'img-')), () => new Date());
    await expect(store.ingest(head, { author: 't', source: 't' })).rejects.toMatchObject({ statusCode: 413 });
  });
});
