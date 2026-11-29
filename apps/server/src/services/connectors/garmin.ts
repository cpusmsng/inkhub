import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FetchFn } from '../../fetch-fn.js';
import { schema, type Db } from '../../db/index.js';
import { localDay } from '../calendar.js';
import type { SecretStore } from '../secrets.js';
import { GarminClient, GarminError, parseTokenImport, tokenExpiry, type GarminActivityRaw, type GarminTokens, type JrKid, type MfaState } from './garmin-client.js';

/**
 * Garmin Connect connector (the first in the catalog; Hermes used to do this via `push_steps.py`).
 * Sign-in with user name and password (+ MFA) right in the web, the password is not stored – only
 * DI tokens in the vault. Every 15 minutes: today's steps and goal (to the Steps widget as person
 * `personName`), kids' steps from Garmin Jr. (the same parent account, vivokid API) and recent
 * activities (page source "Garmin" for bindings).
 */

export const GARMIN_ID = 'garmin';
const TOKENS_SECRET = 'connector:garmin:tokens';
export const GARMIN_SYNC_MS = 15 * 60_000;
/** a sign-in in progress with MFA is valid for 10 minutes */
const MFA_TTL_MS = 10 * 60_000;
const ACTIVITY_LIMIT = 10;
/** kid's goal when Garmin does not return one (not 7500, so it cannot be mistaken for a real one) */
const KID_DEFAULT_GOAL = 8000;
/**
 * Garmin Jr. (vivokid) is protected by Cloudflare: frequent calls from the server end with 429 "Just a moment…"
 * for the whole domain. So the family (kids and their connectId) is loaded once a week and steps go via
 * Garmin Connect; after a block vivokid is not called for 1 h, then 2, 4… at most 24 h.
 */
const FAMILY_REFRESH_MS = 7 * 24 * 3600_000;
const JR_BACKOFF_MS = 3600_000;
const JR_BACKOFF_MAX_MS = 24 * 3600_000;
/** Garmin Jr. leaderboard at most once per this (kids' steps only grow after the watch syncs via the phone) */
const BOARD_MIN_MS = 30 * 60_000;

export type ConnectorStatus = 'disconnected' | 'pending' | 'ok' | 'error' | 'reauth';

export const STATUS_TEXT: Record<ConnectorStatus, string> = {
  disconnected: 'not connected',
  pending: 'waiting for the first sync',
  ok: 'syncing',
  error: 'sync error',
  reauth: 'sign in again',
};

export interface GarminActivity {
  id: number;
  name: string;
  /** type key from Garmin (`running`, `cycling`, …) */
  type: string;
  /** ISO UTC */
  start: string | null;
  distanceM: number | null;
  durationS: number | null;
  calories: number | null;
  avgHr: number | null;
  steps: number | null;
}

export interface GarminKid {
  /** kid id in Garmin Jr. */
  id: string;
  /** name from Garmin Jr. */
  name: string;
  /** null = steps could not be read (the widget keeps the last value of today) */
  steps: number | null;
  goal: number | null;
  /** id of the kid's Garmin Connect account (kid token); stored so Garmin Jr. is not called all the time */
  connectId?: string | null;
}

/** Garmin Jr. (vivokid): when the family was last loaded and protection against the Cloudflare block. */
export interface GarminJrState {
  familyId: number | null;
  familyAt: string | null;
  /** until when vivokid is not called (after 429 "Just a moment…") */
  blockedUntil: string | null;
  /** how many blocks in a row (the delay doubles) */
  blocks: number;
  /** last leaderboard call (at most once per 30 min) */
  boardAt?: string | null;
}

export interface GarminData {
  /** steps day (local, `YYYY-MM-DD`) */
  date: string;
  steps: number | null;
  goal: number | null;
  activities: GarminActivity[];
  /** kids from Garmin Jr. (empty = no family or turned off) */
  kids?: GarminKid[];
  /** error with the kids (the parent's steps were stored anyway) */
  kidsError?: string | null;
  /** names under which the connector last wrote steps (old ones are deleted after a rename) */
  published?: string[];
  jr?: GarminJrState;
  /** ISO time of the last successful sync */
  updatedAt: string;
}

export interface GarminConfig {
  /** person name in the Steps widget (e.g. "Alex"); empty = first name from the profile */
  personName: string;
  /** send steps to the Steps widget */
  steps: boolean;
  /** kids' steps from Garmin Jr. to the Steps widget */
  kids: boolean;
  /** custom kid names in the widget by id (e.g. `{"12345678": "Anna"}`) */
  kidNames: Record<string, string>;
}

const DEFAULT_CONFIG: GarminConfig = { personName: '', steps: true, kids: true, kidNames: {} };

export interface GarminView {
  id: 'garmin';
  status: ConnectorStatus;
  statusText: string;
  account: string | null;
  config: GarminConfig;
  /** name the steps go under (config or from the profile) */
  personName: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  tokenExpiresAt: string | null;
  data: GarminData | null;
}

export type GarminLoginResult = { status: 'ok'; connector: GarminView } | { status: 'mfa'; loginId: string; method: string };

export interface GarminDeps {
  db: Db;
  secrets: SecretStore;
  fetchFn: FetchFn;
  timeZone: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** steps to the Steps widget (merged with the other people) */
  setSteps: (people: { name: string; steps: number; goal: number }[], opts?: { drop?: string[] }) => void;
  /** source data changed (re-render pages with bindings) */
  onUpdate?: () => void;
  /** Garmin refused the sign-in (webhook) */
  onReauth?: () => void;
}

/** `2026-11-10 16:05:12` (GMT from Garmin) → ISO UTC */
function gmtIso(s: string | null | undefined): string | null {
  if (!s) return null;
  const d = new Date(`${s.trim().replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function mapActivity(a: GarminActivityRaw): GarminActivity {
  return {
    id: a.activityId,
    name: (a.activityName ?? '').trim() || 'Activity',
    type: a.activityType?.typeKey ?? 'other',
    start: gmtIso(a.startTimeGMT),
    distanceM: num(a.distance),
    durationS: num(a.duration),
    calories: num(a.calories),
    avgHr: num(a.averageHR),
    steps: num(a.steps),
  };
}

export class GarminConnector {
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<GarminView> | null = null;
  private loginBusy = false;
  private failures = { count: 0, nextAt: 0 };
  private readonly pending = new Map<string, { state: MfaState; expires: number }>();

  constructor(private readonly d: GarminDeps) {
    this.now = d.now ?? (() => new Date());
  }


  // ── status ─────────────────────────────────────────────────────────────────
  private row() {
    return this.d.db.select().from(schema.connectors).where(eq(schema.connectors.id, GARMIN_ID)).get() ?? null;
  }

  private patch(set: Partial<typeof schema.connectors.$inferInsert>): void {
    const at = this.now().toISOString();
    const exists = this.row();
    if (exists) this.d.db.update(schema.connectors).set({ ...set, updatedAt: at }).where(eq(schema.connectors.id, GARMIN_ID)).run();
    else this.d.db.insert(schema.connectors).values({ id: GARMIN_ID, createdAt: at, updatedAt: at, ...set }).run();
  }

  config(): GarminConfig {
    try {
      return { ...DEFAULT_CONFIG, ...(JSON.parse(this.row()?.config ?? '{}') as Partial<GarminConfig>) };
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  data(): GarminData | null {
    const raw = this.row()?.data;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as GarminData;
    } catch {
      return null;
    }
  }

  status(): ConnectorStatus {
    return (this.row()?.status as ConnectorStatus | undefined) ?? 'disconnected';
  }

  get connected(): boolean {
    const s = this.status();
    return s !== 'disconnected';
  }

  /** Person name in the Steps widget (null = does not send steps). */
  personName(): string | null {
    const row = this.row();
    if (!row || row.status === 'disconnected') return null;
    const c = this.config();
    if (!c.steps) return null;
    return (c.personName.trim() || firstName(row.account) || 'Garmin').slice(0, 20);
  }

  /** Kid's name in the widget (custom from the settings, otherwise from Garmin Jr.). */
  kidName(kid: { id: string; name: string }): string {
    return ((this.config().kidNames[kid.id] ?? '').trim() || kid.name).slice(0, 20);
  }

  /**
   * People whose steps of today the connector actually wrote at the last sync – only those are
   * skipped in the ext API from Hermes. A kid whose steps Garmin Jr. did not return is not claimed
   * by the connector (otherwise it would vanish from the widget: the connector does not write it and the server would drop Hermes).
   */
  stepNames(): string[] {
    const row = this.row();
    if (!row || row.status === 'disconnected') return [];
    const d = this.data();
    if (!d || d.date !== localDay(this.now().getTime(), this.d.timeZone)) return [];
    return d.published ?? [];
  }

  private tokens(): GarminTokens | null {
    if (!this.d.secrets.available) return null;
    const raw = this.d.secrets.get(TOKENS_SECRET);
    return raw ? (JSON.parse(raw) as GarminTokens) : null;
  }

  private client(tokens: GarminTokens | null = this.tokens()): GarminClient {
    const c = new GarminClient(tokens, { fetchFn: this.d.fetchFn, sleep: this.d.sleep, now: this.now, random: this.d.random });
    // the refresh token changes on every refresh – store it right away, otherwise it would be lost after a restart
    c.onTokens = (t) => this.d.secrets.set(TOKENS_SECRET, JSON.stringify(t));
    return c;
  }

  view(): GarminView {
    const row = this.row();
    const status = (row?.status as ConnectorStatus | undefined) ?? 'disconnected';
    let exp: number | null = null;
    try {
      const t = this.tokens();
      exp = t ? tokenExpiry(t.accessToken) : null;
    } catch {
      exp = null;
    }
    return {
      id: 'garmin',
      status,
      statusText: STATUS_TEXT[status],
      account: row?.account ?? null,
      config: this.config(),
      personName: this.personName(),
      lastSyncAt: row?.lastSyncAt ?? null,
      lastSuccessAt: row?.lastSuccessAt ?? null,
      lastError: row?.lastError ?? null,
      lastErrorAt: row?.lastErrorAt ?? null,
      tokenExpiresAt: exp ? new Date(exp).toISOString() : null,
      data: this.data(),
    };
  }

  // ── connecting ─────────────────────────────────────────────────────────────
  private requireSecrets(): void {
    if (!this.d.secrets.available) throw new GarminError('SECRETS_KEY is missing in the server .env – Garmin tokens cannot be stored safely.', 'network', 503);
  }

  /** User name and password (the password is not stored). With MFA returns `loginId` for `verifyMfa`. */
  async login(email: string, password: string): Promise<GarminLoginResult> {
    this.requireSecrets();
    if (this.loginBusy) throw new GarminError('A sign-in is already in progress, wait for it to finish.', 'network', 409);
    this.loginBusy = true;
    try {
      const r = await this.client(null).login(email, password);
      if (r.status === 'mfa') {
        this.prunePending();
        const loginId = randomBytes(16).toString('hex');
        this.pending.set(loginId, { state: r.state, expires: this.now().getTime() + MFA_TTL_MS });
        return { status: 'mfa', loginId, method: r.state.method };
      }
      return { status: 'ok', connector: await this.adopt(r.tokens) };
    } finally {
      this.loginBusy = false;
    }
  }

  async verifyMfa(loginId: string, code: string): Promise<GarminView> {
    this.requireSecrets();
    this.prunePending();
    const p = this.pending.get(loginId);
    if (!p) throw new GarminError('The sign-in expired – enter the password again.', 'mfa', 410);
    try {
      const tokens = await this.client(null).verifyMfa(p.state, code);
      this.pending.delete(loginId);
      return await this.adopt(tokens);
    } catch (err) {
      // a wrong code can be retried, any other error ends the session
      if (!(err instanceof GarminError && err.kind === 'mfa')) this.pending.delete(loginId);
      throw err;
    }
  }

  /** Tokens from `garmin_tokens.json` (python-garminconnect) – when Garmin blocks the sign-in from the server. */
  async importTokens(json: string): Promise<GarminView> {
    this.requireSecrets();
    return this.adopt(parseTokenImport(json));
  }

  private prunePending(): void {
    const t = this.now().getTime();
    for (const [k, v] of this.pending) if (v.expires <= t) this.pending.delete(k);
  }

  /** New tokens: store, find the account and sync right away. */
  private async adopt(tokens: GarminTokens): Promise<GarminView> {
    this.d.secrets.set(TOKENS_SECRET, JSON.stringify(tokens));
    const client = this.client(tokens);
    const profile = await client.profile();
    this.patch({ status: 'pending', account: profile.fullName || profile.displayName, lastError: null, lastErrorAt: null });
    this.failures = { count: 0, nextAt: 0 };
    return this.sync();
  }

  disconnect(): void {
    this.d.secrets.delete(TOKENS_SECRET);
    this.d.db.delete(schema.connectors).where(eq(schema.connectors.id, GARMIN_ID)).run();
    this.pending.clear();
    this.d.onUpdate?.();
  }

  setConfig(patch: Partial<GarminConfig>): GarminView {
    const next = { ...this.config(), ...patch };
    this.patch({ config: JSON.stringify(next) });
    return this.view();
  }

  /** Garmin Jr. protection state from the last data (a copy to modify). */
  private jrState(prev: GarminData | null): GarminJrState {
    return { familyId: prev?.jr?.familyId ?? null, familyAt: prev?.jr?.familyAt ?? null, blockedUntil: prev?.jr?.blockedUntil ?? null, blocks: prev?.jr?.blocks ?? 0, boardAt: prev?.jr?.boardAt ?? null };
  }

  private vivokidAllowed(jr: GarminJrState): boolean {
    return !jr.blockedUntil || this.now().getTime() >= Date.parse(jr.blockedUntil);
  }

  /** Error from vivokid: on 429 from Cloudflare doubles the delay. Returns text for the user. */
  private vivokidFailed(jr: GarminJrState, err: unknown, what: string): string {
    if (err instanceof GarminError && err.kind === 'blocked') {
      jr.blocks += 1;
      const wait = Math.min(JR_BACKOFF_MAX_MS, JR_BACKOFF_MS * 2 ** (jr.blocks - 1));
      jr.blockedUntil = new Date(this.now().getTime() + wait).toISOString();
      return `${what}: Cloudflare is temporarily blocking Garmin Jr., next attempt at ${this.hhmm(jr.blockedUntil)}`;
    }
    return `${what}: ${(err as Error).message}`;
  }

  private hhmm(iso: string): string {
    return new Intl.DateTimeFormat('en-GB', { timeZone: this.d.timeZone, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  }

  /**
   * Kids' steps:
   * 1. the list of kids (id, name, connectId) from Garmin Jr. – only when missing or older than a week
   *    and vivokid is not in the delay after a block; otherwise the stored one,
   * 2. for each kid the token of their account and the daily summary via Garmin Connect (that gets through for the server),
   * 3. the family leaderboard in vivokid only as a fallback for kids without steps.
   */
  private async fetchKids(client: GarminClient, date: string, prev: GarminData | null): Promise<{ kids: GarminKid[]; error: string | null; jr: GarminJrState }> {
    const jr = this.jrState(prev);
    const errors: string[] = [];
    let list: JrKid[] = (prev?.kids ?? []).map((k) => ({ id: k.id, name: k.name, connectId: k.connectId ?? null }));
    const stale = !list.length || list.some((k) => !k.connectId) || !jr.familyAt || this.now().getTime() - Date.parse(jr.familyAt) > FAMILY_REFRESH_MS;
    if (stale && this.vivokidAllowed(jr)) {
      try {
        const fam = await client.family();
        Object.assign(jr, { familyId: fam.familyId, familyAt: this.now().toISOString(), blockedUntil: null, blocks: 0 });
        list = fam.kids;
      } catch (err) {
        errors.push(this.vivokidFailed(jr, err, 'family'));
      }
    } else if (stale && jr.blockedUntil) {
      errors.push(`family: Garmin Jr. is paused after a Cloudflare block until ${this.hhmm(jr.blockedUntil)}`);
    }
    if (!list.length) return { kids: [], error: errors.length ? `Kids: ${errors.join('; ')}` : null, jr };
    const res = new Map(list.map((k) => [k.id, { steps: null as number | null, goal: null as number | null }]));
    for (const k of list) {
      if (!k.connectId) continue;
      try {
        const d = await client.kidDaily(k.connectId, date);
        Object.assign(res.get(k.id)!, { steps: d.steps, goal: d.goal });
      } catch (err) {
        errors.push(`${k.name}: ${(err as Error).message}`);
      }
    }
    const boardFresh = !!jr.boardAt && this.now().getTime() - Date.parse(jr.boardAt) < BOARD_MIN_MS;
    if (list.some((k) => res.get(k.id)!.steps === null) && jr.familyId && this.vivokidAllowed(jr) && !boardFresh) {
      try {
        jr.boardAt = this.now().toISOString();
        for (const r of await client.leaderboard(jr.familyId, date)) {
          const x = res.get(String(r.id));
          if (x && x.steps === null) x.steps = num(r.steps);
        }
      } catch (err) {
        errors.push(this.vivokidFailed(jr, err, 'leaderboard'));
      }
    }
    // between leaderboard calls (or during a block) the last value of today stays
    if (prev?.date === date) {
      for (const k of prev.kids ?? []) {
        const x = res.get(k.id);
        if (x && x.steps === null && k.steps !== null) Object.assign(x, { steps: k.steps, goal: x.goal ?? k.goal });
      }
    }
    const kids = list.map((k) => ({ id: k.id, name: k.name, connectId: k.connectId, ...res.get(k.id)! }));
    const missing = kids.filter((k) => k.steps === null).map((k) => k.name);
    return { kids, error: missing.length ? `Kids without steps (${missing.join(', ')}): ${errors.join('; ') || 'Garmin returned no value'}` : null, jr };
  }

  /** Garmin Jr. diagnostics (button in the Garmin detail). */
  async diagnoseKids(): Promise<{ step: string; ok: boolean; detail: string }[]> {
    const tokens = this.tokens();
    if (!tokens) return [{ step: 'sign-in', ok: false, detail: 'Garmin is not connected.' }];
    const prev = this.data();
    const jr = this.jrState(prev);
    const allowed = this.vivokidAllowed(jr);
    const cached = (prev?.kids ?? []).map((k) => ({ id: k.id, name: k.name, connectId: k.connectId ?? null }));
    const r = await this.client(tokens).jrDiagnose(localDay(this.now().getTime(), this.d.timeZone), {
      vivokid: allowed,
      blockedText: jr.blockedUntil ? `Cloudflare block – the server does not call Garmin Jr. until ${this.hhmm(jr.blockedUntil)}, so the block does not get longer` : '',
      cachedKids: cached,
    });
    // the server remembers the diagnostics result: kids with connectId, or another block
    if (prev && (r.family || r.blocked)) {
      if (r.family) {
        Object.assign(jr, { familyId: r.family.familyId, familyAt: this.now().toISOString(), blockedUntil: null, blocks: 0 });
        const old = new Map((prev.kids ?? []).map((k) => [k.id, k]));
        prev.kids = r.family.kids.map((k) => ({ id: k.id, name: k.name, connectId: k.connectId, steps: old.get(k.id)?.steps ?? null, goal: old.get(k.id)?.goal ?? null }));
      } else {
        this.vivokidFailed(jr, new GarminError('429', 'blocked'), 'diagnostika');
      }
      this.patch({ data: JSON.stringify({ ...prev, jr }) });
    }
    return r.steps;
  }

  // ── sync ───────────────────────────────────────────────────────────────────
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Once a minute: syncs when 15 min have passed (with backoff after an error). */
  async tick(): Promise<void> {
    const row = this.row();
    if (!row || row.status === 'disconnected' || row.status === 'reauth') return;
    const t = this.now().getTime();
    if (this.failures.nextAt > t) return;
    const last = row.lastSyncAt ? Date.parse(row.lastSyncAt) : 0;
    if (t - last < GARMIN_SYNC_MS) return;
    await this.sync().catch(() => undefined);
  }

  sync(): Promise<GarminView> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doSync().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async doSync(): Promise<GarminView> {
    const at = this.now().toISOString();
    const tokens = this.tokens();
    if (!tokens) {
      this.patch({ status: 'reauth', lastSyncAt: at, lastError: 'Tokens missing – sign in.', lastErrorAt: at });
      return this.view();
    }
    const client = this.client(tokens);
    try {
      const profile = await client.profile();
      const date = localDay(this.now().getTime(), this.d.timeZone);
      const [summary, list] = await Promise.all([client.dailySummary(profile.displayName, date), client.activities(ACTIVITY_LIMIT)]);
      const config = this.config();
      const previous = this.data();
      let kids: GarminKid[] = [];
      let kidsError: string | null = null;
      let jr = previous?.jr;
      if (config.kids) {
        try {
          const r = await this.fetchKids(client, date, previous);
          kids = r.kids;
          kidsError = r.error;
          jr = r.jr;
        } catch (err) {
          if (err instanceof GarminError && err.kind === 'reauth') throw err;
          kidsError = `Deti: ${(err as Error).message}`;
          // the last known kids stay (names, connectId), steps without a new value
          kids = (previous?.kids ?? []).map((k) => ({ ...k, steps: null }));
        }
      }
      const data: GarminData = {
        date,
        steps: num(summary.totalSteps),
        goal: num(summary.dailyStepGoal),
        activities: (Array.isArray(list) ? list : []).map(mapActivity),
        kids,
        kidsError,
        jr,
        updatedAt: at,
      };
      this.patch({ status: 'ok', account: profile.fullName || profile.displayName, data: JSON.stringify(data), lastSyncAt: at, lastSuccessAt: at, lastError: null, lastErrorAt: null });
      this.failures = { count: 0, nextAt: 0 };
      const people: { name: string; steps: number; goal: number }[] = [];
      const name = this.personName();
      if (name && data.steps !== null) people.push({ name, steps: data.steps, goal: data.goal ?? 10000 });
      // a kid without a value is not sent: the widget keeps its last value of today
      for (const k of kids) if (k.steps !== null) people.push({ name: this.kidName(k), steps: k.steps, goal: k.goal ?? KID_DEFAULT_GOAL });
      // renamed/removed people disappear right away; a kid without a value today stays with the last one
      const known = [name, ...kids.map((k) => this.kidName(k))].filter((n): n is string => !!n);
      const drop = (previous?.published ?? []).filter((n) => !known.includes(n));
      if (people.length || drop.length) this.d.setSteps(people, { drop });
      this.patch({ data: JSON.stringify({ ...data, published: people.map((p) => p.name) }) });
      this.d.onUpdate?.();
    } catch (err) {
      const e = err instanceof GarminError ? err : new GarminError((err as Error).message, 'network');
      const reauth = e.kind === 'reauth';
      const wasReauth = this.status() === 'reauth';
      this.patch({ status: reauth ? 'reauth' : 'error', lastSyncAt: at, lastError: e.message, lastErrorAt: at });
      if (!reauth) {
        // 1, 2, 4 … max 60 min
        this.failures.count++;
        this.failures.nextAt = this.now().getTime() + Math.min(60, 2 ** (this.failures.count - 1)) * 60_000;
      } else if (!wasReauth) {
        this.d.onReauth?.();
      }
    }
    return this.view();
  }
}

function firstName(account: string | null | undefined): string | null {
  const n = account?.trim().split(/\s+/)[0];
  return n || null;
}
