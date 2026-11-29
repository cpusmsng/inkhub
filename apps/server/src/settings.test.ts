import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { buildTestApp } from './test/auth.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const MEMBER = 'session=user-session';

let built: App | null = null;
afterEach(async () => built?.app.close());

async function setup(env: Record<string, string> = {}) {
  const fetched: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    return Response.json({ warnings: [] });
  }) as typeof fetch;
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-settings-')), ...env });
  built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn, logger: false });
  const req = (method: 'GET' | 'PUT', cookie: string, payload?: unknown) =>
    built!.app.inject({ method, url: '/api/settings/general', headers: { cookie, origin: ORIGIN }, payload: payload as never });
  return { req, fetched };
}

describe('general settings (web)', () => {
  it('defaults come from env: English speech-to-text, MeteoAlarm off', async () => {
    const { req } = await setup();
    const r = await req('GET', ADMIN);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ voiceLanguage: 'en', voiceLanguageDefault: 'en', warningsCountry: '', warningsCountryDefault: '' });
    expect(r.json().voiceLanguages.length).toBeGreaterThan(5);
    expect(r.json().warningsCountries).toContain('germany');
    expect(built!.voice.language).toBe('en');
    expect(built!.warnings.enabled).toBe(false);
  });

  it('admin changes the language and the country; null = back to the env default; members cannot', async () => {
    const { req, fetched } = await setup({ VOICE_LANGUAGE: 'de' });
    expect((await req('PUT', MEMBER, { voiceLanguage: 'fr' })).statusCode).toBe(403);

    const r = await req('PUT', ADMIN, { voiceLanguage: 'zh', warningsCountry: 'Germany' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ voiceLanguage: 'zh', warningsCountry: 'germany' });
    expect(built!.voice.language).toBe('zh');
    await new Promise((res) => setTimeout(res, 10));
    expect(fetched.some((u) => u.endsWith('/feeds-germany'))).toBe(true);

    expect((await req('PUT', ADMIN, { voiceLanguage: 'english' })).statusCode).toBe(400);
    expect((await req('PUT', ADMIN, { warningsCountry: '../x' })).statusCode).toBe(400);

    const back = await req('PUT', ADMIN, { voiceLanguage: null, warningsCountry: '' });
    expect(back.json()).toMatchObject({ voiceLanguage: 'de', warningsCountry: '' });
    expect(built!.voice.language).toBe('de');
  });
});
