/**
 * Voice notes: upload from the device (Ogg Opus), transcription via OpenAI (mock fetch),
 * note on the board, history on the web, missing key, retries and recovery after a restart.
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb, type Db } from './db/index.js';
import { formatEuro } from '@inkhub/render-core';
import { OPENAI_TRANSCRIBE_URL, oggOpusInfo } from './services/voice.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const USER = 'session=user-session';

// ── Ogg Opus for tests (the server does not decode packet contents) ───────────
function oggPage(flags: number, granule: bigint, seq: number, body: Buffer): Buffer {
  const lacing: number[] = [];
  let rem = body.length;
  while (rem >= 255) {
    lacing.push(255);
    rem -= 255;
  }
  lacing.push(rem);
  const h = Buffer.alloc(27);
  h.write('OggS', 0, 'latin1');
  h[5] = flags;
  h.writeBigUInt64LE(granule, 6);
  h.writeUInt32LE(0x1234, 14);
  h.writeUInt32LE(seq, 18);
  h[26] = lacing.length;
  return Buffer.concat([h, Buffer.from(lacing), body]);
}

/** Ogg Opus with the given duration (pre-skip 312, 48 kHz granule). */
function makeOgg(durationMs: number, packetBytes = 60): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  head.writeUInt32LE(16000, 12);
  const tags = Buffer.alloc(20);
  tags.write('OpusTags', 0, 'latin1');
  tags.writeUInt32LE(4, 8);
  tags.write('test', 12, 'latin1');
  const frames = Math.max(1, Math.round(durationMs / 20));
  const pages = [oggPage(2, 0n, 0, head), oggPage(0, 0n, 1, tags)];
  let seq = 2;
  for (let done = 0; done < frames; ) {
    const n = Math.min(50, frames - done);
    done += n;
    const last = done === frames;
    // one "packet" per page is enough (the server reads only the granule)
    pages.push(oggPage(last ? 4 : 0, BigInt(312 + done * 960), seq++, Buffer.alloc(packetBytes * n > 2000 ? 2000 : packetBytes * n, 0x55)));
  }
  return Buffer.concat(pages);
}

// ── fake OpenAI and SSO ──────────────────────────────────────────────────────
interface SttCall {
  auth: string | null;
  model: string;
  language: string;
  file: { name: string; type: string; size: number };
}
let sttCalls: SttCall[] = [];
let sttReplies: (() => Response | Promise<Response>)[] = [];

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  if (url === OPENAI_TRANSCRIBE_URL) {
    const form = init!.body as FormData;
    const file = form.get('file') as File;
    sttCalls.push({ auth: headers.get('authorization'), model: String(form.get('model')), language: String(form.get('language')), file: { name: file.name, type: file.type, size: file.size } });
    const next = sttReplies.shift();
    return next ? next() : Response.json({ text: 'Buy milk and bread.' });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let app: FastifyInstance;
let built: App;
let db: Db;
let dataDir: string;

async function start(env: Record<string, string> = { OPENAI_API_KEY: 'sk-test-123' }, reuse = false) {
  if (!reuse) {
    db = openDb(':memory:');
    dataDir = mkdtempSync(join(tmpdir(), 'inkhub-voice-'));
  }
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: dataDir, ...env });
  built = await buildTestApp({ config, db, fetchFn: fakeFetch, logger: false, sleep: async () => {} });
  app = built.app;
}

beforeEach(async () => {
  sttCalls = [];
  sttReplies = [];
  await start();
});
afterEach(async () => app.close());

const web = (method: 'GET' | 'POST' | 'DELETE', url: string, cookie = ADMIN, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { cookie, origin: ORIGIN, ...extra } });

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.3.0', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie: ADMIN, origin: ORIGIN }, payload: { code: '123456', name: 'Kitchen' } });
  const { token, device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  // tests run with the real time: quiet hours (22–7) would hold back frame changes in the evening
  await app.inject({ method: 'PATCH', url: `/api/devices/${device_id}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { quietSleep: false } });
  return { deviceId: device_id as string, auth: { authorization: `Bearer ${token}` } };
}

const upload = (auth: Record<string, string>, body: Buffer, type = 'audio/ogg') =>
  app.inject({ method: 'POST', url: '/api/device/v1/voice', headers: { ...auth, 'content-type': type }, payload: body });

const sync = async (auth: Record<string, string>, etag: string | null = null) =>
  (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: etag, telemetry: { usb: false } } })).json();

describe('oggOpusInfo', () => {
  it('duration from the granule of the last page minus pre-skip', () => {
    expect(oggOpusInfo(makeOgg(3000))).toEqual({ durationMs: 3000, pages: 5 });
    expect(oggOpusInfo(makeOgg(20))?.durationMs).toBe(20);
  });
  it('rejects a truncated file, another format and headers only', () => {
    const ok = makeOgg(2000);
    expect(oggOpusInfo(ok.subarray(0, ok.length - 5))).toBeNull();
    expect(oggOpusInfo(Buffer.concat([ok, Buffer.from('xx')]))).toBeNull();
    expect(oggOpusInfo(Buffer.from('RIFF....WAVEfmt ' + 'x'.repeat(60)))).toBeNull();
    const vorbis = Buffer.from(ok);
    vorbis.write('OpusHeaX', 28, 'latin1');
    expect(oggOpusInfo(vorbis)).toBeNull();
    // headers only (OpusHead + OpusTags) = zero duration
    expect(oggOpusInfo(ok.subarray(0, 47 + 48))).toEqual({ durationMs: 0, pages: 2 });
  });
});

describe('upload from the device', () => {
  it('rejects without a token, with a bad token or type', async () => {
    const { auth } = await pairDevice();
    expect((await upload({}, makeOgg(2000))).statusCode).toBe(401);
    expect((await upload({ authorization: 'Bearer zly' }, makeOgg(2000))).statusCode).toBe(401);
    expect((await upload(auth, makeOgg(2000), 'application/octet-stream')).statusCode).toBe(415);
    const json = await app.inject({ method: 'POST', url: '/api/device/v1/voice', headers: auth, payload: { a: 1 } });
    expect(json.statusCode).toBe(415);
    expect(sttCalls).toHaveLength(0);
  });

  it('limits: size, duration, valid Ogg Opus', async () => {
    const { auth } = await pairDevice();
    expect((await upload(auth, Buffer.alloc(2 * 1024 * 1024 + 1, 1))).statusCode).toBe(413);
    expect((await upload(auth, Buffer.from('this is not ogg, but long enough for a header…………'))).statusCode).toBe(400);
    const short = await upload(auth, makeOgg(300));
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toMatch(/too short/);
    expect((await upload(auth, makeOgg(70_000, 20))).statusCode).toBe(400);
    expect(built.voice.list(10)).toHaveLength(0);
  });

  it('transcript → note on the board from "Voice", the display shows the board', async () => {
    const { auth, deviceId } = await pairDevice();
    const first = await sync(auth);
    expect(first.voice_keys).toEqual(['KEY0']);
    const res = await upload(auth, makeOgg(4200));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'done', duration_ms: 4200, text: 'Buy milk and bread.' });
    // multipart for OpenAI: model, language (default en), key only in the header
    expect(sttCalls).toEqual([{ auth: 'Bearer sk-test-123', model: 'gpt-4o-transcribe', language: 'en', file: expect.objectContaining({ type: 'audio/ogg' }) }]);
    const board = (await web('GET', '/api/board')).json();
    expect(board.messages).toEqual([expect.objectContaining({ sender: 'Voice', text: 'Buy milk and bread.' })]);
    const note = built.voice.list(1)[0]!;
    expect(note).toMatchObject({ status: 'done', deviceId, deviceName: 'Kitchen', attempts: 1, boardMessageId: board.messages[0].id, model: 'gpt-4o-transcribe' });
    expect(existsSync(join(dataDir, 'voice', `${note.id}.ogg`))).toBe(true);
    // next sync: new information on the board (frame change + sound)
    const after = await sync(auth, first.frame.etag);
    expect(after.frame.changed).toBe(true);
    expect(built.display.target(built.display.getDevice(deviceId)!).kind).toBe('board');
  });

  it('savings voice command: add / subtract / new balance; what it does not understand goes to the board with a hint', async () => {
    const { auth } = await pairDevice();
    const kid = async (name: string) => (await app.inject({ method: 'POST', url: '/api/savings/kids', headers: { cookie: ADMIN, origin: ORIGIN }, payload: { name } })).json().id as string;
    const ben = await kid('Ben');
    const anna = await kid('Anna');
    const say = async (text: string) => {
      sttReplies.push(() => Response.json({ text }));
      expect((await upload(auth, makeOgg(2500))).statusCode).toBe(201);
    };
    const balance = (id: string) => built.savings.kidView(id).balanceCents;
    const boardTexts = async () => ((await web('GET', '/api/board')).json().messages as { text: string; sender: string }[]).map((m) => `${m.sender}: ${m.text}`);

    await say('Savings, add 5 euros to Ben.');
    expect(balance(ben)).toBe(500);
    await say('Savings. Anna has 42 euros.');
    expect(balance(anna)).toBe(4200);
    await say('savings take 2,50 € from Anna');
    expect(balance(anna)).toBe(3950);
    await say('Savings give Ben twenty-five euros');
    expect(balance(ben)).toBe(3000);
    // a new balance does not count towards the level (saved in total), a deposit does
    expect(built.savings.kidView(anna).history[1]).toMatchObject({ kind: 'adjust', amountCents: 4200, createdBy: 'voice (Kitchen)' });
    expect(built.savings.kidView(anna).lifetimeCents).toBe(0);
    // there is no savings page: confirmation on the board, not a transcript from "Voice"
    const texts = await boardTexts();
    expect(texts).toContain(`Savings: Savings – Ben: +${formatEuro(500)}, total ${formatEuro(500)}.`);
    expect(texts).toContain(`Savings: Savings – Anna: new balance ${formatEuro(4200)} (+${formatEuro(4200)}).`);
    expect(texts.some((t) => t.startsWith('Voice:'))).toBe(false);
    // not understood: a hint on the board, nothing is recorded
    await say('Savings, buy me an ice cream.');
    expect((await boardTexts()).some((t) => /didn't understand “Savings, buy me an ice cream\.”: missing what to do/.test(t))).toBe(true);
    await say('Savings, subtract 100 euros from Ben.');
    expect((await boardTexts()).some((t) => t.includes(`Ben only has ${formatEuro(3000)}`))).toBe(true);
    expect(balance(ben)).toBe(3000);
    // without the hotword: a plain voice note
    await say('Buy milk.');
    expect(await boardTexts()).toContain('Voice: Buy milk.');
    // custom hotword
    await app.inject({ method: 'PUT', url: '/api/savings/config', headers: { cookie: ADMIN, origin: ORIGIN }, payload: { voiceHotword: 'piggy bank' } });
    await say('Piggy bank, plus Anna 1 euro.');
    expect(balance(anna)).toBe(4050);
    await say('Savings, plus Anna 1 euro.');
    expect(balance(anna)).toBe(4050);
  });

  it('the display switches to the board even without "Board when not empty"; paging cancels it', async () => {
    const { auth, deviceId } = await pairDevice();
    await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { boardFirst: false, playlist: [{ pageId: 'test-text', durationS: null }, { pageId: 'test-colors', durationS: null }] } });
    const first = await sync(auth);
    const dev = () => built.display.getDevice(deviceId)!;
    expect(built.display.target(dev()).kind).not.toBe('board');
    expect((await upload(auth, makeOgg(3000))).statusCode).toBe(201);
    expect(built.display.target(dev())).toMatchObject({ kind: 'board', reason: 'board-focus' });
    const after = await sync(auth, first.frame.etag);
    expect(after.frame.changed).toBe(true);
    // next page by button = back to the playlist (the board stays, but no longer in front)
    await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY1', press: 'short', frame_etag: after.frame.etag, telemetry: { usb: false } } });
    expect(built.display.target(dev()).kind).not.toBe('board');
    // after an hour the focus expires by itself
    expect((await upload(auth, makeOgg(2000))).statusCode).toBe(201);
    expect(built.display.target(dev()).kind).toBe('board');
    expect(built.display.boardFocusActive(dev(), new Date(Date.now() + 61 * 60_000))).toBe(false);
  });

  it('STT_MODEL changes the model, a long transcript is shortened on the board', async () => {
    await app.close();
    await start({ OPENAI_API_KEY: 'sk-x', STT_MODEL: 'whisper-1' });
    const { auth } = await pairDevice();
    sttReplies.push(() => Response.json({ text: 'word '.repeat(200) }));
    await upload(auth, makeOgg(2000));
    expect(sttCalls[0]!.model).toBe('whisper-1');
    const msg = (await web('GET', '/api/board')).json().messages[0];
    expect(msg.text.length).toBe(600);
    expect(msg.text.endsWith('…')).toBe(true);
    expect(built.voice.list(1)[0]!.text!.length).toBeGreaterThan(600);
  });

  it('VOICE_LANGUAGE sets the speech-to-text language', async () => {
    await app.close();
    await start({ OPENAI_API_KEY: 'sk-x', VOICE_LANGUAGE: 'de' });
    const { auth } = await pairDevice();
    await upload(auth, makeOgg(2000));
    expect(sttCalls[0]!.language).toBe('de');
  });

  it('silence (empty transcript) adds nothing to the board', async () => {
    const { auth } = await pairDevice();
    sttReplies.push(() => Response.json({ text: '  ' }));
    expect((await upload(auth, makeOgg(1500))).json().status).toBe('done');
    expect((await web('GET', '/api/board')).json().count).toBe(0);
  });

  it('a command (seam for later commands) can handle the transcript instead of the board', async () => {
    await app.close();
    const seen: string[] = [];
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-voice-')), OPENAI_API_KEY: 'k' });
    built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, logger: false, sleep: async () => {}, voiceCommands: [(t) => (seen.push(t), true)] });
    app = built.app;
    const { auth } = await pairDevice();
    await upload(auth, makeOgg(1500));
    expect(seen).toEqual(['Buy milk and bread.']);
    expect((await web('GET', '/api/board')).json().count).toBe(0);
    expect(built.voice.list(1)[0]).toMatchObject({ status: 'done', boardMessageId: null });
  });

  it('voice_keys by the button mapping', async () => {
    const { auth, deviceId } = await pairDevice();
    const r = await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { buttons: { 'KEY0.long': { action: 'none' }, 'KEY1.long': { action: 'voice' } } } });
    expect(r.statusCode).toBe(200);
    expect((await sync(auth)).voice_keys).toEqual(['KEY1']);
  });

  it('recording limit per device', async () => {
    const { auth } = await pairDevice();
    for (let i = 0; i < 20; i++) expect((await upload(auth, makeOgg(600))).statusCode).toBe(201);
    expect((await upload(auth, makeOgg(600))).statusCode).toBe(429);
  });
});

describe('transcription errors', () => {
  it('5xx is retried (3 attempts in total), then status error; a new transcription from the web succeeds', async () => {
    const { auth } = await pairDevice();
    for (let i = 0; i < 3; i++) sttReplies.push(() => Response.json({ error: { message: 'server overloaded' } }, { status: 503 }));
    const res = (await upload(auth, makeOgg(2000))).json();
    expect(res).toMatchObject({ status: 'error', text: null });
    expect(sttCalls).toHaveLength(3);
    const note = built.voice.get(res.id)!;
    expect(note).toMatchObject({ status: 'error', attempts: 3 });
    expect(note.error).toContain('OpenAI 503: server overloaded');
    expect((await web('GET', '/api/board')).json().count).toBe(0);

    const again = await web('POST', `/api/voice/${res.id}/transcribe`, USER);
    expect(again.statusCode).toBe(200);
    expect(again.json().note).toMatchObject({ status: 'done', text: 'Buy milk and bread.', error: null });
    expect((await web('GET', '/api/board')).json().count).toBe(1);
  });

  it('one network failure and then success = done on the second attempt', async () => {
    const { auth } = await pairDevice();
    sttReplies.push(() => {
      throw new TypeError('fetch failed');
    });
    const res = (await upload(auth, makeOgg(2000))).json();
    expect(res.status).toBe('done');
    expect(built.voice.get(res.id)!.attempts).toBe(2);
  });

  it('401 (bad key) is not retried', async () => {
    const { auth } = await pairDevice();
    sttReplies.push(() => Response.json({ error: { message: 'Incorrect API key provided' } }, { status: 401 }));
    const res = (await upload(auth, makeOgg(2000))).json();
    expect(res.status).toBe('error');
    expect(sttCalls).toHaveLength(1);
    expect(built.voice.get(res.id)!.error).toBe('OpenAI 401: Incorrect API key provided');
  });

  it('a new transcript replaces the text of a note not yet marked as done', async () => {
    const { auth } = await pairDevice();
    const res = (await upload(auth, makeOgg(2000))).json();
    sttReplies.push(() => Response.json({ text: 'Buy milk and butter.' }));
    await web('POST', `/api/voice/${res.id}/transcribe`);
    const board = (await web('GET', '/api/board')).json();
    expect(board.messages.map((m: { text: string }) => m.text)).toEqual(['Buy milk and butter.']);
  });
});

describe('without OPENAI_API_KEY', () => {
  it('the recording is stored with status "waiting for OPENAI_API_KEY" and transcribed after a restart with a key', async () => {
    await app.close();
    await start({});
    const { auth } = await pairDevice();
    const res = await upload(auth, makeOgg(2500));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'no_key', text: null });
    expect(sttCalls).toHaveLength(0);
    const list = (await web('GET', '/api/voice')).json();
    expect(list.configured).toBe(false);
    expect(list.notes[0]).toMatchObject({ status: 'no_key', error: 'waiting for OPENAI_API_KEY', duration_ms: 2500 });
    // new transcription from the web without a key: still waiting
    expect((await web('POST', `/api/voice/${res.json().id}/transcribe`)).json().note.status).toBe('no_key');

    // "restart" with a key on the same DB and DATA_DIR
    await app.close();
    await start({ OPENAI_API_KEY: 'sk-new' }, true);
    await built.voice.resume();
    expect(built.voice.get(res.json().id)).toMatchObject({ status: 'done', text: 'Buy milk and bread.' });
    expect(sttCalls[0]!.auth).toBe('Bearer sk-new');
  });

  it('a transcription interrupted by a restart (pending) finishes after start', async () => {
    const { auth } = await pairDevice();
    // recording stored, but the transcription did not finish (e.g. server crash during the call)
    await sync(auth);
    const device = built.hub.devices()[0]!;
    const row = built.voice.store(device, makeOgg(1800));
    expect(row.status).toBe('pending');
    await app.close();
    await start({ OPENAI_API_KEY: 'sk-test-123' }, true);
    await built.voice.resume();
    expect(built.voice.get(row.id)!.status).toBe('done');
    expect((await web('GET', '/api/board')).json().messages[0].sender).toBe('Voice');
  });
});

describe('web: voice note history', () => {
  it('signed-in only; list, playback (audio/ogg, Range), delete', async () => {
    const { auth } = await pairDevice();
    const { id } = (await upload(auth, makeOgg(3000))).json();
    const ogg = makeOgg(3000);

    expect((await app.inject({ url: '/api/voice' })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/voice/${id}/audio.ogg` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/voice/${id}/transcribe`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: `/api/voice/${id}`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    // a device token is not enough for the web
    expect((await app.inject({ url: '/api/voice', headers: auth })).statusCode).toBe(401);

    const list = (await web('GET', '/api/voice', USER)).json();
    expect(list).toMatchObject({ configured: true, model: 'gpt-4o-transcribe' });
    expect(list.notes[0]).toMatchObject({ id, status: 'done', device_name: 'Kitchen', duration_ms: 3000, audio_url: `/api/voice/${id}/audio.ogg` });

    const audio = await web('GET', `/api/voice/${id}/audio.ogg`, USER);
    expect(audio.statusCode).toBe(200);
    expect(audio.headers['content-type']).toBe('audio/ogg');
    expect(audio.headers['accept-ranges']).toBe('bytes');
    expect(audio.rawPayload.equals(ogg)).toBe(true);
    const part = await web('GET', `/api/voice/${id}/audio.ogg`, USER, { range: 'bytes=0-99' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 0-99/${ogg.length}`);
    expect(part.rawPayload.length).toBe(100);
    const tail = await web('GET', `/api/voice/${id}/audio.ogg`, USER, { range: 'bytes=-10' });
    expect(tail.rawPayload.equals(ogg.subarray(ogg.length - 10))).toBe(true);
    expect((await web('GET', `/api/voice/${id}/audio.ogg`, USER, { range: `bytes=${ogg.length}-` })).statusCode).toBe(416);

    // anyone signed in may delete (like the board); the note on the board stays
    const del = await web('DELETE', `/api/voice/${id}`, USER);
    expect(del.statusCode).toBe(200);
    expect(existsSync(join(dataDir, 'voice', `${id}.ogg`))).toBe(false);
    expect((await web('GET', `/api/voice/${id}/audio.ogg`)).statusCode).toBe(404);
    expect((await web('DELETE', `/api/voice/${id}`)).statusCode).toBe(404);
    expect((await web('GET', '/api/board')).json().count).toBe(1);
  });

  it('delete without Origin (CSRF) is refused', async () => {
    const { auth } = await pairDevice();
    const { id } = (await upload(auth, makeOgg(1000))).json();
    expect((await app.inject({ method: 'DELETE', url: `/api/voice/${id}`, headers: { cookie: ADMIN } })).statusCode).toBe(403);
    expect(built.voice.get(id)).not.toBeNull();
  });
});
