import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desc, eq, inArray } from 'drizzle-orm';
import { BOARD_TEXT_MAX, VOICE_MAX_BYTES, VOICE_MAX_MS, VOICE_MIN_MS } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { Clock, Device } from './display.js';

/**
 * Voice notes (push-to-talk on the green button). The device sends Ogg Opus, the server stores
 * it in `DATA_DIR/voice/<id>.ogg`, transcribes it via OpenAI (`gpt-4o-transcribe`, language from
 * `VOICE_LANGUAGE`) and adds the transcript to the board (sender "Voice"). Transcriptions in
 * progress survive a restart (`resume()` at start). Without `OPENAI_API_KEY` the recording is only
 * stored (status `no_key`).
 */

export type VoiceRow = typeof schema.voiceNotes.$inferSelect;
export type VoiceStatus = 'pending' | 'done' | 'error' | 'no_key';

export const OPENAI_TRANSCRIBE_URL = 'https://api.openai.com/v1/audio/transcriptions';
export const SENDER = 'Voice';
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [2_000, 8_000];
const REQUEST_TIMEOUT_MS = 60_000;
export const NO_KEY_MESSAGE = 'waiting for OPENAI_API_KEY';
export const DEFAULT_VOICE_LANGUAGE = 'en';

export interface VoiceNoteDto {
  id: number;
  device_id: string | null;
  device_name: string;
  created_at: string;
  duration_ms: number;
  bytes: number;
  status: VoiceStatus;
  text: string | null;
  error: string | null;
  attempts: number;
  model: string | null;
  transcribed_at: string | null;
  board_message_id: number | null;
  audio_url: string;
}

export const voiceDto = (r: VoiceRow): VoiceNoteDto => ({
  id: r.id,
  device_id: r.deviceId,
  device_name: r.deviceName,
  created_at: r.createdAt,
  duration_ms: r.durationMs,
  bytes: r.bytes,
  status: r.status as VoiceStatus,
  text: r.text,
  error: r.error,
  attempts: r.attempts,
  model: r.model,
  transcribed_at: r.transcribedAt,
  board_message_id: r.boardMessageId,
  audio_url: `/api/voice/${r.id}/audio.ogg`,
});

export class VoiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class SttError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface OggOpusInfo {
  durationMs: number;
  pages: number;
}

/**
 * Ogg Opus check (RFC 7845) without decoding: the whole body is whole Ogg pages, the first one
 * carries `OpusHead`. Duration = granule of the last page (48 kHz) minus pre-skip. null = not
 * Ogg Opus or truncated.
 */
export function oggOpusInfo(buf: Buffer): OggOpusInfo | null {
  if (buf.length < 47 || buf.toString('latin1', 0, 4) !== 'OggS') return null;
  const firstBody = 27 + buf[26]!;
  if (buf.toString('latin1', firstBody, firstBody + 8) !== 'OpusHead') return null;
  const preSkip = buf.readUInt16LE(firstBody + 10);
  let off = 0;
  let pages = 0;
  let granule = 0n;
  while (off < buf.length) {
    if (off + 27 > buf.length || buf.toString('latin1', off, off + 4) !== 'OggS' || buf[off + 4] !== 0) return null;
    const nseg = buf[off + 26]!;
    if (off + 27 + nseg > buf.length) return null;
    let body = 0;
    for (let i = 0; i < nseg; i++) body += buf[off + 27 + i]!;
    const end = off + 27 + nseg + body;
    if (end > buf.length) return null;
    const g = buf.readBigUInt64LE(off + 6);
    if (g !== 0xffffffffffffffffn) granule = g;
    off = end;
    pages++;
  }
  if (pages < 2) return null;
  const samples = Number(granule) - preSkip;
  return { durationMs: Math.max(0, Math.round(samples / 48)), pages };
}

/**
 * What happens to a transcript before the board. A hook for voice commands ("savings, …",
 * "remind me…"): the handler returns true if it handled the transcript, and no note is added to the board.
 */
export type VoiceCommandHandler = (text: string, note: VoiceNoteDto) => Promise<boolean> | boolean;

export interface VoiceBoard {
  /** adds a note to the board, returns its id */
  add: (text: string, note: VoiceRow) => number;
  /** new text of an existing active note; false = already marked as done */
  update: (id: number, text: string) => boolean;
}

export interface VoiceOptions {
  apiKey: string | null;
  model: string;
  /** speech-to-text language (ISO 639-1, default `en`); a function = read on every transcription (web setting) */
  language?: string | (() => string);
  fetchFn: typeof fetch;
  board: VoiceBoard;
  commands?: VoiceCommandHandler[];
  /** tests: no real waiting between attempts */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  log?: (msg: string, detail?: unknown) => void;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class VoiceService {
  private readonly dir: string;
  private readonly jobs = new Map<number, Promise<void>>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly now: Clock,
    private readonly opts: VoiceOptions,
  ) {
    this.dir = join(dataDir, 'voice');
    this.sleep = opts.sleep ?? wait;
  }

  get configured(): boolean {
    return !!this.opts.apiKey;
  }

  get model(): string {
    return this.opts.model;
  }

  get language(): string {
    const l = typeof this.opts.language === 'function' ? this.opts.language() : this.opts.language;
    return l || DEFAULT_VOICE_LANGUAGE;
  }

  path(id: number): string {
    return join(this.dir, `${id}.ogg`);
  }

  get(id: number): VoiceRow | null {
    return this.db.select().from(schema.voiceNotes).where(eq(schema.voiceNotes.id, id)).get() ?? null;
  }

  list(limit: number): VoiceRow[] {
    return this.db.select().from(schema.voiceNotes).orderBy(desc(schema.voiceNotes.id)).limit(limit).all();
  }

  /** Stores a recording from the device. Transcription is started separately (`transcribe`). */
  store(device: Device, audio: Buffer): VoiceRow {
    if (audio.length > VOICE_MAX_BYTES) throw new VoiceError(413, 'The recording is too large');
    const info = oggOpusInfo(audio);
    if (!info) throw new VoiceError(400, 'The body is not valid Ogg Opus');
    if (info.durationMs < VOICE_MIN_MS) throw new VoiceError(400, 'The recording is too short');
    if (info.durationMs > VOICE_MAX_MS) throw new VoiceError(400, 'The recording is too long');
    const at = this.now().toISOString();
    const row = this.db
      .insert(schema.voiceNotes)
      .values({
        deviceId: device.id,
        deviceName: device.name,
        createdAt: at,
        durationMs: info.durationMs,
        bytes: audio.length,
        status: this.configured ? 'pending' : 'no_key',
        error: this.configured ? null : NO_KEY_MESSAGE,
      })
      .returning()
      .get();
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.path(row.id), audio);
    } catch (e) {
      this.db.delete(schema.voiceNotes).where(eq(schema.voiceNotes.id, row.id)).run();
      throw e;
    }
    this.db
      .insert(schema.deviceEvents)
      .values({ deviceId: device.id, at, kind: 'voice', detail: JSON.stringify({ id: row.id, bytes: audio.length, duration_ms: info.durationMs }) })
      .run();
    return row;
  }

  /** Starts (or returns the running) transcription. Errors are written to the note, not thrown. */
  transcribe(id: number): Promise<void> {
    const running = this.jobs.get(id);
    if (running) return running;
    const job = this.run(id)
      .catch((e: unknown) => this.opts.log?.('voice note transcription failed', { id, error: String(e) }))
      .finally(() => this.jobs.delete(id));
    this.jobs.set(id, job);
    return job;
  }

  /** Waits for the transcription at most `ms` and returns the current state of the note. */
  async waitFor(id: number, ms: number): Promise<VoiceRow | null> {
    const job = this.jobs.get(id);
    if (job) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
      clearTimeout(timer);
    }
    return this.get(id);
  }

  /** Transcribe again (from the web): the new text replaces the note on the board unless it is already done. */
  retranscribe(id: number): Promise<void> | null {
    const row = this.get(id);
    if (!row) return null;
    if (this.jobs.has(id)) return this.jobs.get(id)!;
    this.db
      .update(schema.voiceNotes)
      .set({ status: this.configured ? 'pending' : 'no_key', error: this.configured ? null : NO_KEY_MESSAGE, attempts: 0 })
      .where(eq(schema.voiceNotes.id, id))
      .run();
    return this.transcribe(id);
  }

  /** Deletes the recording and the record. The note on the board stays (it is marked as done like any other). */
  delete(id: number): VoiceRow | null {
    const row = this.get(id);
    if (!row) return null;
    this.db.delete(schema.voiceNotes).where(eq(schema.voiceNotes.id, id)).run();
    rmSync(this.path(id), { force: true });
    return row;
  }

  readAudio(id: number): Buffer | null {
    const p = this.path(id);
    return this.get(id) && existsSync(p) ? readFileSync(p) : null;
  }

  /**
   * After the server starts: finish transcriptions interrupted by a restart and, with a new key,
   * also the notes that were waiting for it. One by one, not all at once.
   */
  async resume(): Promise<void> {
    const states: VoiceStatus[] = this.configured ? ['pending', 'no_key'] : [];
    if (!states.length) return;
    const rows = this.db.select({ id: schema.voiceNotes.id }).from(schema.voiceNotes).where(inArray(schema.voiceNotes.status, states)).all();
    for (const r of rows) await this.transcribe(r.id);
  }

  private set(id: number, patch: Partial<VoiceRow>): void {
    this.db.update(schema.voiceNotes).set(patch).where(eq(schema.voiceNotes.id, id)).run();
  }

  private async run(id: number): Promise<void> {
    const row = this.get(id);
    if (!row) return;
    if (!this.opts.apiKey) {
      this.set(id, { status: 'no_key', error: NO_KEY_MESSAGE });
      return;
    }
    const p = this.path(id);
    if (!existsSync(p)) {
      this.set(id, { status: 'error', error: 'The recording file is missing' });
      return;
    }
    const audio = readFileSync(p);
    this.set(id, { status: 'pending', error: null });
    let attempts = row.attempts;
    let lastError = '';
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      if (i > 0) await this.sleep(BACKOFF_MS[i - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!);
      attempts++;
      this.set(id, { attempts });
      try {
        const text = (await this.request(audio, id)).trim();
        const current = this.get(id);
        if (!current) return; // deleted in the meantime
        const boardMessageId = await this.deliver(current, text);
        this.set(id, { status: 'done', text, error: null, model: this.opts.model, transcribedAt: this.now().toISOString(), boardMessageId });
        return;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        if (!(e instanceof SttError) || !e.retryable) break;
      }
    }
    this.opts.log?.('voice note transcription failed', { id, error: lastError });
    if (this.get(id)) this.set(id, { status: 'error', error: lastError.slice(0, 500) });
  }

  /** Transcript to the board (or a command). Returns the note id, null = no note. */
  private async deliver(row: VoiceRow, text: string): Promise<number | null> {
    if (!text) return null; // silence, nothing recognized
    for (const handler of this.opts.commands ?? []) {
      if (await handler(text, voiceDto({ ...row, text }))) return null;
    }
    const clipped = text.length > BOARD_TEXT_MAX ? `${text.slice(0, BOARD_TEXT_MAX - 1).trimEnd()}…` : text;
    if (row.boardMessageId && this.opts.board.update(row.boardMessageId, clipped)) return row.boardMessageId;
    return this.opts.board.add(clipped, row);
  }

  private async request(audio: Buffer, id: number): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/ogg' }), `note-${id}.ogg`);
    form.append('model', this.opts.model);
    form.append('language', this.language);
    form.append('response_format', 'json');
    let res: Response;
    try {
      res = await this.opts.fetchFn(OPENAI_TRANSCRIBE_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.opts.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new SttError(timeout ? 'OpenAI is not responding (timeout)' : `OpenAI unavailable: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        detail = body.error?.message ?? '';
      } catch {
        detail = '';
      }
      throw new SttError(`OpenAI ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`, res.status === 429 || res.status >= 500);
    }
    const body = (await res.json().catch(() => null)) as { text?: unknown } | null;
    if (!body || typeof body.text !== 'string') throw new SttError('OpenAI: response without text', false);
    return body.text;
  }
}
