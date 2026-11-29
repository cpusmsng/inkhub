import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { PaletteColor } from '@inkhub/protocol';
import { formatEuro, type SavingsData, type SavingsKid } from '@inkhub/render-core';
import { schema, type Db } from '../db/index.js';
import { localParts } from './calendar.js';
import { parseSavingsCommand } from './savings-voice.js';

/**
 * Kids' savings: the parent is the "bank". Kids hand over money, the parent records a deposit
 * (web, ext API from Hermes) and the display shows the piggy banks. Gamification is computed
 * from the transaction history:
 *
 * - **level** by everything the kid has ever saved (deposits, interest, bonuses; withdrawals do not lower it),
 * - **streak** = consecutive weeks (Mon–Sun, local time) with at least one deposit,
 * - **badges** are stored when first earned (never lost),
 * - optional **interest from parents** (% per month) is credited on the 1st from the balance.
 *
 * A reached goal, a new level and a new badge are announced on the board (sender "Savings").
 */

/** `adjust` = balance adjustment to a given amount (correction, by voice "new balance"); does not count in the game */
export type TxKind = 'deposit' | 'withdraw' | 'goal' | 'interest' | 'bonus' | 'adjust';
/** kinds recorded via `addTx` (balance adjustment goes via `setBalance`) */
export const TX_KINDS: TxKind[] = ['deposit', 'withdraw', 'goal', 'interest', 'bonus'];
export const TX_LABEL: Record<TxKind, string> = { deposit: 'deposit', withdraw: 'withdrawal', goal: 'goal reached', interest: 'interest', bonus: 'bonus from parents', adjust: 'balance adjustment' };
/** what counts towards "saved in total" (levels, badges) */
const EARNING: ReadonlySet<string> = new Set(['deposit', 'interest', 'bonus']);

/** Level: from how many cents saved in total it applies. The first always starts at 0. */
export interface Level {
  atCents: number;
  name: string;
}

/** default levels (the admin changes them in Game rules) */
export const DEFAULT_LEVELS: Level[] = [
  { atCents: 0, name: 'Seedling' },
  { atCents: 1000, name: 'Piggy bank' },
  { atCents: 2500, name: 'Coin collector' },
  { atCents: 5000, name: 'Saver' },
  { atCents: 10000, name: 'Treasurer' },
  { atCents: 20000, name: 'Banker' },
  { atCents: 50000, name: 'Investor' },
  { atCents: 100000, name: 'Tycoon' },
];

export interface KidStats {
  balanceCents: number;
  /** the highest balance the kid ever had */
  maxBalanceCents: number;
  lifetimeCents: number;
  deposits: number;
  goalsDone: number;
  streakWeeks: number;
  maxStreak: number;
  interests: number;
  /** days since the first deposit (null = none) */
  daysSaving: number | null;
  /** days since the last withdrawal for spending (null = never) */
  daysSinceWithdraw: number | null;
}

/**
 * Badge rule kinds. `value` is a count (deposits, goals, interest), weeks, days or cents
 * (saved in total, balance at once).
 */
export const BADGE_KINDS = {
  deposits: { label: 'number of deposits', unit: 'count' },
  streak: { label: 'weeks in a row with a deposit', unit: 'weeks' },
  no_spend: { label: 'days of saving without spending', unit: 'days' },
  goals: { label: 'goals reached', unit: 'count' },
  lifetime: { label: 'saved in total', unit: 'cents' },
  balance: { label: 'balance at once', unit: 'cents' },
  interests: { label: 'interest payments', unit: 'count' },
} as const;
export type BadgeKind = keyof typeof BADGE_KINDS;

export interface BadgeRule {
  /** stable id (an earned badge is remembered by it even after the name or threshold changes) */
  key: string;
  name: string;
  kind: BadgeKind;
  value: number;
  enabled: boolean;
}

export const DEFAULT_BADGES: BadgeRule[] = [
  { key: 'first_coin', name: 'First coin', kind: 'deposits', value: 1, enabled: true },
  { key: 'regular', name: 'Regular', kind: 'deposits', value: 10, enabled: true },
  { key: 'streak_4', name: 'A month in a row', kind: 'streak', value: 4, enabled: true },
  { key: 'streak_12', name: 'A steady quarter', kind: 'streak', value: 12, enabled: true },
  { key: 'patience', name: 'Patience', kind: 'no_spend', value: 30, enabled: true },
  { key: 'first_goal', name: 'Dream come true', kind: 'goals', value: 1, enabled: true },
  { key: 'three_goals', name: 'Goal master', kind: 'goals', value: 3, enabled: true },
  { key: 'hundred', name: 'Hundred club', kind: 'lifetime', value: 10000, enabled: true },
  { key: 'interest', name: 'Money at work', kind: 'interests', value: 1, enabled: true },
];

/** keys of the default badges before the English release (earned badges stored under them still count) */
const LEGACY_BADGE_KEYS: Record<string, string> = {
  prva_minca: 'first_coin',
  pravidelny: 'regular',
  seria_4: 'streak_4',
  seria_12: 'streak_12',
  trpezlivost: 'patience',
  prvy_ciel: 'first_goal',
  tri_ciele: 'three_goals',
  stovkar: 'hundred',
  urok: 'interest',
};
const earnedKeys = (keys: string[]) => new Set(keys.flatMap((k) => (LEGACY_BADGE_KEYS[k] ? [k, LEGACY_BADGE_KEYS[k]] : [k])));

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** "4 weeks in a row with a deposit", "saved €100 in total", "first deposit" */
export function badgeText(b: Pick<BadgeRule, 'kind' | 'value'>): string {
  const v = b.value;
  switch (b.kind) {
    case 'deposits':
      return v === 1 ? 'first deposit' : `${v} ${plural(v, 'deposit', 'deposits')}`;
    case 'streak':
      return `${v} ${plural(v, 'week', 'weeks')} in a row with a deposit`;
    case 'no_spend':
      return `${v} ${plural(v, 'day', 'days')} of saving without spending`;
    case 'goals':
      return v === 1 ? 'first goal reached' : `${v} goals reached`;
    case 'lifetime':
      return `saved ${formatEuro(v)} in total`;
    case 'balance':
      return `${formatEuro(v)} in the piggy bank at once`;
    case 'interests':
      return v === 1 ? 'first interest' : `${v} interest payments`;
  }
}

export function badgeEarned(b: BadgeRule, s: KidStats): boolean {
  if (!b.enabled) return false;
  switch (b.kind) {
    case 'deposits':
      return s.deposits >= b.value;
    case 'streak':
      return s.maxStreak >= b.value;
    case 'no_spend':
      return s.daysSaving !== null && s.daysSaving >= b.value && (s.daysSinceWithdraw === null || s.daysSinceWithdraw >= b.value);
    case 'goals':
      return s.goalsDone >= b.value;
    case 'lifetime':
      return s.lifetimeCents >= b.value;
    case 'balance':
      return s.maxBalanceCents >= b.value;
    case 'interests':
      return s.interests >= b.value;
  }
}

const COLORS: PaletteColor[] = ['red', 'blue', 'green', 'yellow'];
const DAY = 86_400_000;

export interface SavingsConfig {
  /** interest from parents in % per month (0 = off) */
  interestPct: number;
  /** announcements on the board (goal, level, badge) */
  announce: boolean;
  /** after a deposit, show the savings page on the display (minutes, 0 = no) */
  showMinutes: number;
  /** voice commands (green button, long press): enabled and the word at the start */
  voiceEnabled: boolean;
  voiceHotword: string;
  /** levels sorted by amount, the first from 0 */
  levels: Level[];
  badges: BadgeRule[];
}
const DEFAULT_CONFIG: SavingsConfig = { interestPct: 0, announce: true, showMinutes: 10, voiceEnabled: true, voiceHotword: 'savings', levels: DEFAULT_LEVELS, badges: DEFAULT_BADGES };

/** Levels sorted, without duplicate amounts, the first always from 0. */
export function normalizeLevels(levels: Level[]): Level[] {
  const sorted = [...levels].filter((l) => l.name.trim()).sort((a, b) => a.atCents - b.atCents);
  const out: Level[] = [];
  for (const l of sorted) if (!out.some((x) => x.atCents === l.atCents)) out.push({ atCents: Math.max(0, Math.round(l.atCents)), name: l.name.trim() });
  if (!out.length) return DEFAULT_LEVELS;
  out[0] = { ...out[0]!, atCents: 0 };
  return out;
}
const CONFIG_KEY = 'savings:config';

export class SavingsError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface TxView {
  id: number;
  at: string;
  kind: TxKind;
  kindText: string;
  amountCents: number;
  note: string | null;
  createdBy: string;
}

export interface KidView extends SavingsKid {
  stats: KidStats;
  history: TxView[];
}

export interface SavingsDeps {
  timeZone: string;
  /** balances changed (re-render) */
  onChange?: () => void;
  /** announcement on the board */
  announce?: (text: string) => void;
  /** after a deposit, show the savings page (if there is one) */
  showPage?: (minutes: number) => boolean | void;
}

/** Monday of the week (local date) as `YYYY-MM-DD` */
export function weekKey(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  const day = Date.UTC(p.y, p.M - 1, p.d);
  const dow = (new Date(day).getUTCDay() + 6) % 7;
  return new Date(day - dow * DAY).toISOString().slice(0, 10);
}

const prevWeek = (key: string) => new Date(Date.parse(`${key}T00:00:00Z`) - 7 * DAY).toISOString().slice(0, 10);

export function levelOf(lifetimeCents: number, levels: Level[] = DEFAULT_LEVELS): SavingsKid['level'] {
  let n = 0;
  for (let i = 0; i < levels.length; i++) if (lifetimeCents >= levels[i]!.atCents) n = i;
  const next = levels[n + 1];
  return { n, name: levels[n]!.name, next: next ? { name: next.name, atCents: next.atCents } : null };
}

/** Stats from transactions (sorted by time). */
export function kidStats(txs: { at: string; kind: string; amountCents: number }[], now: Date, tz: string): KidStats {
  let balance = 0;
  let maxBalance = 0;
  let lifetime = 0;
  let deposits = 0;
  let goalsDone = 0;
  let interests = 0;
  let firstDeposit: number | null = null;
  let lastWithdraw: number | null = null;
  const weeks = new Set<string>();
  for (const t of txs) {
    balance += t.amountCents;
    maxBalance = Math.max(maxBalance, balance);
    if (t.amountCents > 0 && EARNING.has(t.kind)) lifetime += t.amountCents;
    const at = Date.parse(t.at);
    if (t.kind === 'deposit') {
      deposits++;
      weeks.add(weekKey(at, tz));
      if (firstDeposit === null) firstDeposit = at;
    }
    if (t.kind === 'goal') goalsDone++;
    if (t.kind === 'interest') interests++;
    if (t.kind === 'withdraw') lastWithdraw = at;
  }
  // streak: from this week (if it has a deposit), otherwise from last week – this week is not over yet
  let k = weekKey(now.getTime(), tz);
  if (!weeks.has(k)) k = prevWeek(k);
  let streak = 0;
  while (weeks.has(k)) {
    streak++;
    k = prevWeek(k);
  }
  // longest streak in the history (badges)
  let maxStreak = 0;
  for (const w of weeks) {
    if (weeks.has(prevWeek(w))) continue;
    let n = 0;
    let x = w;
    while (weeks.has(x)) {
      n++;
      x = new Date(Date.parse(`${x}T00:00:00Z`) + 7 * DAY).toISOString().slice(0, 10);
    }
    maxStreak = Math.max(maxStreak, n);
  }
  const days = (ms: number | null) => (ms === null ? null : Math.floor((now.getTime() - ms) / DAY));
  return { balanceCents: balance, maxBalanceCents: maxBalance, lifetimeCents: lifetime, deposits, goalsDone, streakWeeks: streak, maxStreak, interests, daysSaving: days(firstDeposit), daysSinceWithdraw: days(lastWithdraw) };
}

export class SavingsService {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly d: SavingsDeps,
  ) {}

  // ── settings ───────────────────────────────────────────────────────────────
  config(): SavingsConfig {
    const row = this.db.select().from(schema.kv).where(eq(schema.kv.key, CONFIG_KEY)).get();
    try {
      const c = { ...DEFAULT_CONFIG, ...(row ? (JSON.parse(row.value) as Partial<SavingsConfig>) : {}) };
      return { ...c, levels: normalizeLevels(c.levels?.length ? c.levels : DEFAULT_LEVELS), badges: Array.isArray(c.badges) ? c.badges : DEFAULT_BADGES };
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  setConfig(patch: Partial<SavingsConfig>): SavingsConfig {
    const next = { ...this.config(), ...patch };
    if (patch.levels) next.levels = normalizeLevels(patch.levels);
    if (patch.badges) {
      const keys = new Set<string>();
      next.badges = patch.badges.filter((b) => b.name.trim() && !keys.has(b.key) && keys.add(b.key)).map((b) => ({ ...b, name: b.name.trim(), value: Math.max(1, Math.round(b.value)) }));
    }
    const at = this.now().toISOString();
    this.db
      .insert(schema.kv)
      .values({ key: CONFIG_KEY, value: JSON.stringify(next), updatedAt: at })
      .onConflictDoUpdate({ target: schema.kv.key, set: { value: JSON.stringify(next), updatedAt: at } })
      .run();
    // interest starts with the next month (not retroactively for this one)
    if (next.interestPct > 0) {
      const month = this.month();
      this.db.update(schema.savingsKids).set({ interestMonth: month }).where(isNull(schema.savingsKids.interestMonth)).run();
    }
    // lower badge threshold: whoever already meets it gets the badge right away (with an announcement)
    if (patch.badges) this.tick();
    this.d.onChange?.();
    return this.config();
  }

  private month(at = this.now()): string {
    const p = localParts(at.getTime(), this.d.timeZone);
    return `${p.y}-${String(p.M).padStart(2, '0')}`;
  }

  // ── kids ───────────────────────────────────────────────────────────────────
  private kidRows() {
    return this.db.select().from(schema.savingsKids).where(isNull(schema.savingsKids.archivedAt)).orderBy(asc(schema.savingsKids.sort), asc(schema.savingsKids.createdAt)).all();
  }

  private kidRow(id: string) {
    const row = this.db.select().from(schema.savingsKids).where(and(eq(schema.savingsKids.id, id), isNull(schema.savingsKids.archivedAt))).get();
    if (!row) throw new SavingsError('Kid not found in savings', 404);
    return row;
  }

  /** Kid by id or name (ext API: "Anna", ignoring diacritics and case). */
  findKid(ref: string): string | null {
    const key = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
    const rows = this.kidRows();
    return (rows.find((r) => r.id === ref) ?? rows.find((r) => key(r.name) === key(ref)))?.id ?? null;
  }

  addKid(input: { name: string; color?: PaletteColor }): KidView {
    const rows = this.kidRows();
    if (rows.length >= 6) throw new SavingsError('At most 6 kids');
    const id = `kid_${randomBytes(6).toString('hex')}`;
    const at = this.now().toISOString();
    this.db
      .insert(schema.savingsKids)
      .values({ id, name: input.name.trim(), color: input.color ?? COLORS[rows.length % COLORS.length]!, sort: rows.length, createdAt: at, interestMonth: this.month() })
      .run();
    this.d.onChange?.();
    return this.kidView(id);
  }

  updateKid(id: string, patch: { name?: string; color?: PaletteColor; goalName?: string | null; goalCents?: number | null; sort?: number }): KidView {
    this.kidRow(id);
    const set: Partial<typeof schema.savingsKids.$inferInsert> = {};
    if (patch.name !== undefined) set.name = patch.name.trim();
    if (patch.color !== undefined) set.color = patch.color;
    if (patch.sort !== undefined) set.sort = patch.sort;
    if (patch.goalName !== undefined || patch.goalCents !== undefined) {
      const name = patch.goalName?.trim() || null;
      const cents = patch.goalCents ?? null;
      if (!!name !== !!cents) throw new SavingsError('A goal needs both a name and an amount');
      set.goalName = name;
      set.goalCents = cents;
    }
    if (Object.keys(set).length) this.db.update(schema.savingsKids).set(set).where(eq(schema.savingsKids.id, id)).run();
    this.d.onChange?.();
    return this.kidView(id);
  }

  /** Archive (the history stays in the DB, the kid disappears from the display). */
  removeKid(id: string): void {
    this.kidRow(id);
    this.db.update(schema.savingsKids).set({ archivedAt: this.now().toISOString() }).where(eq(schema.savingsKids.id, id)).run();
    this.d.onChange?.();
  }

  // ── transactions ───────────────────────────────────────────────────────────
  private txRows(kidId: string) {
    return this.db.select().from(schema.savingsTx).where(eq(schema.savingsTx.kidId, kidId)).orderBy(asc(schema.savingsTx.at), asc(schema.savingsTx.id)).all();
  }

  private statsOf(kidId: string): KidStats {
    return kidStats(this.txRows(kidId), this.now(), this.d.timeZone);
  }

  /**
   * New transaction. `amountCents` is a positive amount; the kind sets the sign (withdrawal and
   * reached goal subtract). The balance must not go negative. Returns the kid and what got "unlocked".
   */
  addTx(input: { kidId: string; kind: TxKind; amountCents: number; note?: string | null }, by: string): { kid: KidView; tx: TxView; unlocked: string[] } {
    const kid = this.kidRow(input.kidId);
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new SavingsError('The amount must be positive');
    if (input.amountCents > 1_000_000) throw new SavingsError('The amount is too large (max. €10,000)');
    const sign = input.kind === 'withdraw' || input.kind === 'goal' ? -1 : 1;
    const before = this.statsOf(kid.id);
    if (sign < 0 && input.amountCents > before.balanceCents) throw new SavingsError(`${kid.name} only has ${formatEuro(before.balanceCents)}`);
    const note = input.note?.trim() || (input.kind === 'goal' ? kid.goalName : null) || null;
    const row = this.db
      .insert(schema.savingsTx)
      .values({ kidId: kid.id, at: this.now().toISOString(), kind: input.kind, amountCents: sign * input.amountCents, note, createdBy: by })
      .returning()
      .get();
    // goal reached: bought → the goal is cleared, the kid picks a new one
    if (input.kind === 'goal') this.db.update(schema.savingsKids).set({ goalName: null, goalCents: null }).where(eq(schema.savingsKids.id, kid.id)).run();
    const unlocked = this.celebrate(kid, before, input.kind);
    this.d.onChange?.();
    if (input.kind === 'deposit' || input.kind === 'bonus') {
      const min = this.config().showMinutes;
      if (min > 0) this.d.showPage?.(min);
    }
    return { kid: this.kidView(kid.id), tx: txView(row), unlocked };
  }

  /**
   * New piggy bank balance (correction, by voice "new balance"): the difference is recorded as a
   * balance adjustment, which does not count towards levels, streaks or badges. Returns the kid
   * and the difference (0 = unchanged).
   */
  setBalance(kidId: string, targetCents: number, by: string, note?: string | null): { kid: KidView; diffCents: number } {
    const kid = this.kidRow(kidId);
    if (!Number.isInteger(targetCents) || targetCents < 0 || targetCents > 10_000_000) throw new SavingsError('Invalid piggy bank balance');
    const diff = targetCents - this.statsOf(kid.id).balanceCents;
    if (diff !== 0) {
      this.db
        .insert(schema.savingsTx)
        .values({ kidId: kid.id, at: this.now().toISOString(), kind: 'adjust', amountCents: diff, note: note?.trim() || `new balance ${formatEuro(targetCents)}`, createdBy: by })
        .run();
      this.d.onChange?.();
    }
    return { kid: this.kidView(kid.id), diffCents: diff };
  }

  /**
   * Voice command from a voice note transcript. false = not a savings command (the transcript
   * goes to the board). If it is one, it runs it; the result is shown by the savings page on the
   * display, or, when there is none (or the command was not understood), by a note on the board.
   */
  voiceCommand(text: string, deviceName: string): boolean {
    const cfg = this.config();
    if (!cfg.voiceEnabled || !cfg.voiceHotword.trim()) return false;
    const kids = this.kidRows().map((k) => ({ id: k.id, name: k.name }));
    const r = parseSavingsCommand(text, cfg.voiceHotword, kids);
    if (!r) return false;
    const by = `voice (${deviceName})`;
    if (!r.ok) {
      this.d.announce?.(`Savings – didn't understand “${text.trim().slice(0, 120)}”: ${r.error}. Say e.g. “${cfg.voiceHotword}, add 5 euros to ${kids[0]?.name ?? 'Ben'}”.`);
      return true;
    }
    const c = r.command;
    let line: string;
    try {
      if (c.kind === 'set') {
        const res = this.setBalance(c.kidId, c.cents, by);
        line = `${c.kidName}: new balance ${formatEuro(res.kid.balanceCents)}${res.diffCents ? ` (${res.diffCents > 0 ? '+' : ''}${formatEuro(res.diffCents)})` : ' (unchanged)'}`;
      } else {
        const res = this.addTx({ kidId: c.kidId, kind: c.kind === 'add' ? 'deposit' : 'withdraw', amountCents: c.cents, note: 'by voice' }, by);
        line = `${c.kidName}: ${c.kind === 'add' ? '+' : '−'}${formatEuro(c.cents)}, total ${formatEuro(res.kid.balanceCents)}`;
      }
    } catch (err) {
      this.d.announce?.(`Savings – ${err instanceof SavingsError ? err.message : 'error'} (“${text.trim().slice(0, 80)}”).`);
      return true;
    }
    // feedback: the savings page on the display, otherwise a short note on the board
    const shown = this.d.showPage?.(Math.max(1, cfg.showMinutes || 10));
    if (!shown) this.d.announce?.(`Savings – ${line}.`);
    return true;
  }

  /** Deletes a transaction recorded by mistake (badges stay – they were already earned). */
  deleteTx(id: number): KidView {
    const row = this.db.select().from(schema.savingsTx).where(eq(schema.savingsTx.id, id)).get();
    if (!row) throw new SavingsError('Transaction not found', 404);
    const kid = this.kidRow(row.kidId);
    const after = kidStats(
      this.txRows(kid.id).filter((t) => t.id !== id),
      this.now(),
      this.d.timeZone,
    );
    if (after.balanceCents < 0) throw new SavingsError('The balance would be negative after deleting – delete the later withdrawal first');
    this.db.delete(schema.savingsTx).where(eq(schema.savingsTx.id, id)).run();
    this.d.onChange?.();
    return this.kidView(kid.id);
  }

  /** New badges (stored), level and goal → announcement on the board. Returns texts of what got unlocked. */
  private celebrate(kid: typeof schema.savingsKids.$inferSelect, before: KidStats, kind: TxKind): string[] {
    const after = this.statsOf(kid.id);
    const texts: string[] = [];
    if (kind !== 'goal' && kid.goalCents && before.balanceCents < kid.goalCents && after.balanceCents >= kid.goalCents) {
      texts.push(`${kid.name}: goal ${kid.goalName} is saved up (${formatEuro(kid.goalCents)})!`);
    }
    const levels = this.config().levels;
    const lb = levelOf(before.lifetimeCents, levels);
    const la = levelOf(after.lifetimeCents, levels);
    if (la.n > lb.n) texts.push(`${kid.name}: new level ${la.name}.`);
    for (const b of this.awardBadges(kid.id, after)) texts.push(`${kid.name}: new badge ${b.name} (${badgeText(b)}).`);
    if (texts.length && this.config().announce) this.d.announce?.(texts.join(' '));
    return texts;
  }

  private awardBadges(kidId: string, stats: KidStats): BadgeRule[] {
    const have = earnedKeys(this.db.select().from(schema.savingsBadges).where(eq(schema.savingsBadges.kidId, kidId)).all().map((b) => b.badge));
    const at = this.now().toISOString();
    const fresh = this.config().badges.filter((b) => !have.has(b.key) && badgeEarned(b, stats));
    for (const b of fresh) this.db.insert(schema.savingsBadges).values({ kidId, badge: b.key, at }).onConflictDoNothing().run();
    return fresh;
  }

  // ── interest and timer ─────────────────────────────────────────────────────
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 60 * 60_000);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Once an hour: interest for a new month, time-based badges (patience). */
  tick(): void {
    const cfg = this.config();
    const month = this.month();
    let changed = false;
    for (const kid of this.kidRows()) {
      if (cfg.interestPct > 0 && kid.interestMonth && kid.interestMonth < month) {
        const before = this.statsOf(kid.id);
        const cents = Math.round((before.balanceCents * cfg.interestPct) / 100);
        if (cents > 0) {
          this.db.insert(schema.savingsTx).values({ kidId: kid.id, at: this.now().toISOString(), kind: 'interest', amountCents: cents, note: `interest ${cfg.interestPct}% for ${kid.interestMonth}`, createdBy: 'interest' }).run();
          this.celebrate(kid, before, 'interest');
          changed = true;
        }
      }
      if (kid.interestMonth !== month) this.db.update(schema.savingsKids).set({ interestMonth: month }).where(eq(schema.savingsKids.id, kid.id)).run();
      const fresh = this.awardBadges(kid.id, this.statsOf(kid.id));
      if (fresh.length) {
        changed = true;
        if (cfg.announce) this.d.announce?.(fresh.map((b) => `${kid.name}: new badge ${b.name} (${badgeText(b)}).`).join(' '));
      }
    }
    if (changed) this.d.onChange?.();
  }

  // ── views ──────────────────────────────────────────────────────────────────
  kidView(id: string): KidView {
    const kid = this.kidRow(id);
    const txs = this.txRows(id);
    const stats = kidStats(txs, this.now(), this.d.timeZone);
    const earned = earnedKeys(this.db.select().from(schema.savingsBadges).where(eq(schema.savingsBadges.kidId, id)).all().map((b) => b.badge));
    const cfg = this.config();
    return {
      id: kid.id,
      name: kid.name,
      color: kid.color as PaletteColor,
      balanceCents: stats.balanceCents,
      goal: kid.goalName && kid.goalCents ? { name: kid.goalName, targetCents: kid.goalCents } : null,
      level: levelOf(stats.lifetimeCents, cfg.levels),
      lifetimeCents: stats.lifetimeCents,
      streakWeeks: stats.streakWeeks,
      // a disabled or deleted badge is not shown (it stays in the DB and comes back when enabled)
      badges: cfg.badges.filter((b) => b.enabled && earned.has(b.key)).map((b) => ({ key: b.key, name: b.name })),
      goalsDone: stats.goalsDone,
      stats,
      history: txs.slice(-30).reverse().map(txView),
    };
  }

  kids(): KidView[] {
    return this.kidRows().map((k) => this.kidView(k.id));
  }

  /** Data for rendering (without history). */
  data(): SavingsData {
    return { kids: this.kids().map(({ stats: _s, history: _h, ...k }) => k) };
  }

  recentTx(limit = 20): (TxView & { kidName: string })[] {
    const names = new Map(this.db.select().from(schema.savingsKids).all().map((k) => [k.id, k.name]));
    return this.db
      .select()
      .from(schema.savingsTx)
      .orderBy(desc(schema.savingsTx.at), desc(schema.savingsTx.id))
      .limit(limit)
      .all()
      .map((t) => ({ ...txView(t), kidName: names.get(t.kidId) ?? '?' }));
  }
}

function txView(t: typeof schema.savingsTx.$inferSelect): TxView {
  const kind = t.kind as TxKind;
  return { id: t.id, at: t.at, kind, kindText: TX_LABEL[kind] ?? kind, amountCents: t.amountCents, note: t.note, createdBy: t.createdBy };
}
