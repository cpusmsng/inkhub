import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { Page } from '@inkhub/protocol';
import { formatEuro } from '@inkhub/render-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb, schema, type Db } from './db/index.js';
import { kidStats, levelOf, weekKey } from './services/savings.js';
import { savingsVars } from './services/vars.js';
import { parseAmount, parseSavingsCommand, tokens, wordNumber } from './services/savings-voice.js';

/** Kids' savings: deposits, gamification (level, streak, badges), announcements, interest, ext API. */

const ORIGIN = 'https://inkhub.example.com';
const TZ = 'Europe/Berlin';
const EXT = 'dev-ext-token';
let clock = new Date('2026-11-13T09:00:00Z'); // Friday

const fakeFetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;

describe('gamification (pure functions)', () => {
  it('week from Monday in local time (Sunday 23:30 CET still belongs to the week)', () => {
    expect(weekKey(Date.parse('2026-11-15T22:30:00Z'), TZ)).toBe('2026-11-09');
    expect(weekKey(Date.parse('2026-11-15T23:30:00Z'), TZ)).toBe('2026-11-16');
  });

  it('streak: this week without a deposit does not break it yet, a gap does; the longest streak stays', () => {
    const dep = (iso: string) => ({ at: iso, kind: 'deposit', amountCents: 100 });
    const txs = [dep('2026-10-05T10:00:00Z'), dep('2026-10-12T10:00:00Z'), dep('2026-10-19T10:00:00Z'), dep('2026-10-26T10:00:00Z'), dep('2026-11-02T10:00:00Z'), dep('2026-11-09T10:00:00Z')];
    expect(kidStats(txs, new Date('2026-11-13T09:00:00Z'), TZ)).toMatchObject({ streakWeeks: 6, maxStreak: 6, deposits: 6, balanceCents: 600 });
    // the next week without a deposit: the streak is still alive (the week is not over)
    expect(kidStats(txs, new Date('2026-11-18T09:00:00Z'), TZ).streakWeeks).toBe(6);
    // two weeks later: gone, the longest stays
    expect(kidStats(txs, new Date('2026-11-25T09:00:00Z'), TZ)).toMatchObject({ streakWeeks: 0, maxStreak: 6 });
  });

  it('level by the total saved amount, a withdrawal does not lower it', () => {
    expect(levelOf(0)).toMatchObject({ n: 0, name: 'Seedling', next: { name: 'Piggy bank', atCents: 1000 } });
    expect(levelOf(5000)).toMatchObject({ name: 'Saver' });
    expect(levelOf(2_000_000).next).toBeNull();
    const s = kidStats(
      [
        { at: '2026-11-01T10:00:00Z', kind: 'deposit', amountCents: 6000 },
        { at: '2026-11-02T10:00:00Z', kind: 'withdraw', amountCents: -5000 },
      ],
      clock,
      TZ,
    );
    expect(s).toMatchObject({ balanceCents: 1000, lifetimeCents: 6000 });
  });
});

describe('savings voice commands (parsing)', () => {
  const kids = [
    { id: 'b', name: 'Ben' },
    { id: 'a', name: 'Anna' },
    { id: 'c', name: 'Cyril' },
  ];
  const p = (t: string, hw = 'savings') => parseSavingsCommand(t, hw, kids);
  const cents = (t: string) => {
    const r = p(t);
    return r && r.ok ? r.command.cents : r;
  };

  it('the commands from the help text', () => {
    expect(p('Savings, add 5 euros to Anna')).toEqual({ ok: true, command: { kind: 'add', kidId: 'a', kidName: 'Anna', cents: 500 } });
    expect(p('savings: give Ben 3.50')).toEqual({ ok: true, command: { kind: 'add', kidId: 'b', kidName: 'Ben', cents: 350 } });
    expect(p('savings, subtract 2 euros from Anna')).toMatchObject({ command: { kind: 'sub', kidId: 'a', cents: 200 } });
    expect(p('savings, take 1.20 from Ben')).toMatchObject({ command: { kind: 'sub', kidId: 'b', cents: 120 } });
    expect(p('savings, Anna has 42 euros')).toMatchObject({ command: { kind: 'set', kidId: 'a', cents: 4200 } });
    expect(p('savings, set Ben to 10')).toMatchObject({ command: { kind: 'set', kidId: 'b', cents: 1000 } });
    expect(p('savings, new balance Anna 42')).toMatchObject({ command: { kind: 'set', kidId: 'a', cents: 4200 } });
  });

  it('kind of command: synonyms and precedence', () => {
    const kind = (t: string) => {
      const r = p(t);
      return r && r.ok ? r.command.kind : r;
    };
    expect(kind('Savings, plus Cyril 2 euros')).toBe('add');
    expect(kind('Savings, deposit 2 euros for Cyril')).toBe('add');
    expect(kind('Savings, Cyril saved 2 euros')).toBe('add');
    expect(kind('Savings, put 2 euros in Anna’s piggy bank')).toBe('add');
    expect(kind('Savings, minus 2 euros Cyril')).toBe('sub');
    expect(kind('Savings, Cyril spent 2 euros')).toBe('sub');
    expect(kind('Savings, withdraw 2 euros for Ben')).toBe('sub');
    expect(kind('Savings, remove 2 euros from Ben')).toBe('sub');
    // "has" + a verb: the verb wins; "has got" = balance
    expect(kind('Savings, Anna has spent 3 euros')).toBe('sub');
    expect(kind('Savings, Anna has got 42 euros')).toBe('set');
    // "balance" with add/subtract is not a new balance, "new balance" and "set" always are
    expect(kind("Savings, add 5 euros to Anna's balance")).toBe('add');
    expect(kind("Savings, Ben's balance is 12 euros")).toBe('set');
    expect(kind('Savings, set Anna to 5, she spent the rest')).toBe('set');
    expect(kind('Savings, new balance for Ben: 7 euros')).toBe('set');
  });

  it('amounts in digits', () => {
    expect(cents('Savings, add 12.5€ to Cyril')).toBe(1250);
    expect(cents('Savings, add €5 to Cyril')).toBe(500);
    expect(cents('Savings, add € 7.25 to Cyril')).toBe(725);
    expect(cents('Savings, add 3,50 € to Cyril')).toBe(350);
    expect(cents('Savings, add 5EUR to Cyril')).toBe(500);
    expect(cents('Savings, add 5 euros 50 cents to Cyril')).toBe(550);
    expect(cents('Savings, add 5 euros and 20 cents to Cyril')).toBe(520);
    expect(cents('Savings, add 5 euros 50 to Cyril')).toBe(550);
    expect(cents('Savings, add 50 cents to Cyril')).toBe(50);
    expect(cents('Savings, add 1 cent to Cyril')).toBe(1);
    expect(cents('Savings, set Cyril to 1,250')).toBe(125000);
    expect(cents('Savings, add 5. Cyril.')).toBe(500);
  });

  it('amounts in words up to 999', () => {
    expect(cents('Savings, add five euros to Cyril')).toBe(500);
    expect(cents('Savings, add twenty-five euros to Cyril')).toBe(2500);
    expect(cents('Savings, add twenty five euros to Cyril')).toBe(2500);
    expect(cents('Savings, add forty euros to Cyril')).toBe(4000);
    expect(cents('Savings, add a hundred and five euros to Cyril')).toBe(10500);
    expect(cents('Savings, add one hundred twenty euros to Cyril')).toBe(12000);
    expect(cents('Savings, add hundred euros to Cyril')).toBe(10000);
    expect(cents('Savings, Cyril has nine hundred ninety-nine euros')).toBe(99900);
    expect(cents('Savings, add a euro to Cyril')).toBe(100);
    expect(cents('Savings, add fifteen euros fifty cents to Cyril')).toBe(1550);
    expect(cents('Savings, add fifty cents to Cyril')).toBe(50);
    expect(cents('Savings, add three euros and twenty cents to Cyril')).toBe(320);
    expect(cents('Savings, set Cyril to zero')).toBe(0);
    expect(cents('Savings, set Cyril to 0')).toBe(0);
    expect(cents('Savings, Cyril has nothing')).toBe(0);
  });

  it('number words (unit)', () => {
    const w = (s: string) => wordNumber(tokens(s), 0);
    expect(w('seven')).toEqual({ value: 7, len: 1 });
    expect(w('ninety-nine')).toEqual({ value: 99, len: 2 });
    expect(w('two hundred and thirteen')).toEqual({ value: 213, len: 4 });
    expect(w('a hundred')).toEqual({ value: 100, len: 2 });
    expect(w('a lot')).toBeNull();
    expect(w('constructor')).toBeNull();
    expect(parseAmount(tokens('no amount here'))).toBeNull();
  });

  it('names: case, diacritics, possessive, several words', () => {
    expect(p('SAVINGS, ADD 5 EUROS TO ANNA')).toMatchObject({ command: { kidId: 'a' } });
    expect(p("Savings, add 2 euros to Anna's piggy bank")).toMatchObject({ command: { kidId: 'a', cents: 200 } });
    expect(p('Savings, add 2 euros to Annas piggy bank')).toMatchObject({ command: { kidId: 'a' } });
    expect(parseSavingsCommand('Savings, add 2 euros to Zoe', 'savings', [{ id: 'z', name: 'Zoë' }])).toMatchObject({ command: { kidId: 'z' } });
    expect(parseSavingsCommand('Savings, add 2 euros to Mary Ann', 'savings', [{ id: 'm', name: 'Mary Ann' }, { id: 'n', name: 'Ann' }])).toEqual({ ok: false, error: 'not sure whether Mary Ann or Ann' });
    expect(parseSavingsCommand('Savings, add 2 euros to Anna', 'savings', [{ id: 'n', name: 'Ann' }, { id: 'a', name: 'Anna' }])).toMatchObject({ command: { kidId: 'a' } });
  });

  it('hotword among the first words, also in another form', () => {
    expect(p('Hey, savings, add 2 euros to Anna')).toMatchObject({ ok: true });
    expect(p('OK saving: add 2 euros to Anna')).toMatchObject({ ok: true });
    expect(p('Piggy bank, plus Ben 1 euro', 'piggy bank')).toMatchObject({ ok: true, command: { kidId: 'b', cents: 100 } });
  });

  it('no hotword = null; with the hotword a clear error', () => {
    expect(p('Buy milk and bread.')).toBeNull();
    expect(p('Add 5 euros to Ben, savings.')).toBeNull();
    expect(p('Savings, buy an ice cream')).toEqual({ ok: false, error: 'missing what to do (add, subtract or new balance)' });
    expect(p('Savings, add 5 euros to Frank')).toEqual({ ok: false, error: "unknown kid's name (in savings: Ben, Anna, Cyril)" });
    expect(parseSavingsCommand('Savings, add 5 euros to Frank', 'savings', [])).toEqual({ ok: false, error: "unknown kid's name (in savings: nobody)" });
    expect(p('Savings, add to Anna and Ben 5 euros')).toEqual({ ok: false, error: 'not sure whether Ben or Anna' });
    expect(p('Savings, add some money to Anna')).toEqual({ ok: false, error: 'missing amount (e.g. 5 euros)' });
    expect(p('Savings, add zero euros to Anna')).toEqual({ ok: false, error: 'missing amount (e.g. 5 euros)' });
  });
});

describe('savings API', () => {
  let app: FastifyInstance;
  let built: App;
  let db: Db;
  const web = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, who = 'admin-session') =>
    app.inject({ method, url, headers: { cookie: `session=${who}`, origin: ORIGIN }, payload: payload as never });
  const board = () => built.hub.board.active().map((r) => r.text);

  beforeEach(async () => {
    clock = new Date('2026-11-13T09:00:00Z');
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DEV_EXT_TOKEN: EXT, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-savings-')) });
    db = openDb(':memory:');
    built = await buildTestApp({ config, db, fetchFn: fakeFetch, now: () => clock, logger: false });
    app = built.app;
  });
  afterEach(async () => app.close());

  const addKid = async (name: string) => (await web('POST', '/api/savings/kids', { name })).json() as { id: string };

  it('only the admin adds kids; mom may deposit; a withdrawal above the balance is refused', async () => {
    expect((await web('POST', '/api/savings/kids', { name: 'Anna' }, 'user-session')).statusCode).toBe(403);
    const k = await addKid('Anna');
    const r = await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 500, note: 'pocket money' }, 'user-session');
    expect(r.statusCode).toBe(201);
    expect(r.json().kid).toMatchObject({ balanceCents: 500, level: { name: 'Seedling' }, badges: [{ key: 'first_coin' }], streakWeeks: 1 });
    const bad = await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'withdraw', amountCents: 600 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe(`Anna only has ${formatEuro(500)}`);
    // mom may set a goal, not rename
    expect((await web('PATCH', `/api/savings/kids/${k.id}`, { goalName: 'Lego', goalCents: 2000 }, 'user-session')).statusCode).toBe(200);
    expect((await web('PATCH', `/api/savings/kids/${k.id}`, { name: 'Annie' }, 'user-session')).statusCode).toBe(403);
  });

  it('announcements on the board: badge, level, goal saved up; a reached goal clears the goal and gives a badge', async () => {
    const k = await addKid('Ben');
    await web('PATCH', `/api/savings/kids/${k.id}`, { goalName: 'Ball', goalCents: 1500 });
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 800 });
    expect(board()).toEqual(['Ben: new badge First coin (first deposit).']);
    const r = (await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 800 })).json();
    expect(r.unlocked).toEqual([`Ben: goal Ball is saved up (${formatEuro(1500)})!`, 'Ben: new level Piggy bank.']);
    expect(board()).toHaveLength(2);
    const done = (await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'goal', amountCents: 1500 })).json();
    expect(done.kid).toMatchObject({ balanceCents: 100, goal: null, goalsDone: 1, level: { name: 'Piggy bank' } });
    expect(done.tx).toMatchObject({ kind: 'goal', kindText: 'goal reached', note: 'Ball', amountCents: -1500 });
    expect(done.unlocked).toEqual(['Ben: new badge Dream come true (first goal reached).']);
    // announcements can be turned off
    await web('PUT', '/api/savings/config', { announce: false });
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 5000 });
    expect(board()).toHaveLength(3);
  });

  it('after a deposit the display shows the savings page; the renderer draws it', async () => {
    const k = await addKid('Dora');
    // without a savings page nothing is shown
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 100 });
    expect(built.hub.messages.active()).toBeNull();
    const page = Page.parse({ id: 'savings', name: 'Savings', elements: [{ id: 's', type: 'savings', x: 0, y: 0, w: 800, h: 480 }] });
    await web('PUT', '/api/pages/savings', page);
    await web('POST', '/api/pages/savings/publish', {});
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 250 });
    const m = built.hub.messages.active();
    expect(m).toMatchObject({ kind: 'page', title: 'Savings' });
    const r = built.display.renderPreview(page);
    expect(r.truncated ?? []).toEqual([]);
  });

  it('interest from parents on the 1st of the month from the balance, once a month; badge Money at work', async () => {
    const k = await addKid('Anna');
    await web('PUT', '/api/savings/config', { interestPct: 5 });
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 4000 });
    built.savings.tick();
    expect(built.savings.kidView(k.id).balanceCents).toBe(4000); // still November
    clock = new Date('2026-12-01T06:00:00Z');
    built.savings.tick();
    built.savings.tick();
    const v = built.savings.kidView(k.id);
    expect(v.balanceCents).toBe(4200);
    expect(v.history[0]).toMatchObject({ kind: 'interest', amountCents: 200, note: 'interest 5% for 2026-11' });
    expect(v.badges.map((b) => b.key)).toContain('interest');
  });

  it('badges earned under the old (pre-English) keys still count and are not announced again', async () => {
    const k = await addKid('Anna');
    db.insert(schema.savingsBadges).values({ kidId: k.id, badge: 'prva_minca', at: clock.toISOString() }).run();
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 100 });
    expect(built.savings.kidView(k.id).badges.map((b) => b.key)).toEqual(['first_coin']);
    expect(board()).toEqual([]);
  });

  it('ext API: kid by name without diacritics, negative amount = withdrawal; deleting a mistake', async () => {
    const k = await addKid('Zoë');
    const ext = (payload: unknown) => app.inject({ method: 'POST', url: '/api/ext/v1/savings', headers: { authorization: `Bearer ${EXT}` }, payload: payload as never });
    const r1 = await ext({ kid: 'zoe', amount: 12.5, note: 'from grandma' });
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ kid: 'Zoë', balance: 12.5 });
    expect((await ext({ kid: 'Zoe', amount: -2 })).json()).toMatchObject({ balance: 10.5 });
    expect((await ext({ kid: 'Nobody', amount: 1 })).statusCode).toBe(404);
    // new balance via the ext API (Hermes): an adjustment, not a deposit
    expect((await ext({ kid: 'zoe', amount: 20, kind: 'set' })).json()).toMatchObject({ balance: 20, diff: 9.5 });
    expect((await ext({ kid: 'zoe', amount: 10.5, kind: 'set' })).json()).toMatchObject({ balance: 10.5, diff: -9.5 });
    expect((await ext({ kid: 'zoe', amount: 0 })).statusCode).toBe(400);
    const list = (await app.inject({ url: '/api/ext/v1/savings', headers: { authorization: `Bearer ${EXT}` } })).json();
    expect(list.kids[0]).toMatchObject({ name: 'Zoë', balance: 10.5, level: 'Piggy bank' });
    // deleting a deposit that would leave a negative balance is refused
    const hist = built.savings.kidView(k.id).history;
    const deposit = hist.find((t) => t.kind === 'deposit')!;
    expect((await web('DELETE', `/api/savings/tx/${deposit.id}`)).statusCode).toBe(400);
    const withdraw = hist.find((t) => t.kind === 'withdraw')!;
    expect((await web('DELETE', `/api/savings/tx/${withdraw.id}`)).json()).toMatchObject({ balanceCents: 1250 });
  });

  it('custom levels and badges: sorted by amount, the first from 0; a lower badge threshold awards it right away', async () => {
    const k = await addKid('Anna');
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 3000 });
    const r = await web('PUT', '/api/savings/config', {
      levels: [
        { atCents: 5000, name: 'Gold coin' },
        { atCents: 500, name: 'Silver' },
        { atCents: 100, name: 'Bronze' },
      ],
      badges: [
        { key: 'first_coin', name: 'First coin', kind: 'deposits', value: 1, enabled: false },
        { key: 'b_full_piggy', name: 'Full piggy bank', kind: 'balance', value: 2500, enabled: true },
      ],
    });
    expect(r.statusCode).toBe(200);
    // the first level moves to €0, sorted by amount
    expect(r.json().levels).toEqual([
      { atCents: 0, name: 'Bronze' },
      { atCents: 500, name: 'Silver' },
      { atCents: 5000, name: 'Gold coin' },
    ]);
    const v = built.savings.kidView(k.id);
    expect(v.level).toMatchObject({ name: 'Silver', next: { name: 'Gold coin', atCents: 5000 } });
    // the disabled "First coin" is not shown, the new badge for a €25 balance was awarded right away with an announcement
    expect(v.badges.map((b) => b.name)).toEqual(['Full piggy bank']);
    expect(board().at(-1)).toBe(`Anna: new badge Full piggy bank (${formatEuro(2500)} in the piggy bank at once).`);
    const ov = (await web('GET', '/api/savings')).json();
    expect(ov.badges[1]).toMatchObject({ key: 'b_full_piggy', text: `${formatEuro(2500)} in the piggy bank at once` });
    // a balance "at once" stays met even after a withdrawal
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'withdraw', amountCents: 2900 });
    expect(built.savings.kidView(k.id).badges.map((b) => b.key)).toEqual(['b_full_piggy']);
    // invalid: one level, a bad key, not an admin
    expect((await web('PUT', '/api/savings/config', { levels: [{ atCents: 0, name: 'Only one' }] })).statusCode).toBe(400);
    expect((await web('PUT', '/api/savings/config', { badges: [{ key: 'Bad key', name: 'x', kind: 'goals', value: 1 }] })).statusCode).toBe(400);
    expect((await web('PUT', '/api/savings/config', { interestPct: 1 }, 'user-session')).statusCode).toBe(403);
  });

  it('badge texts', async () => {
    const { badgeText } = await import('./services/savings.js');
    expect(badgeText({ kind: 'deposits', value: 1 })).toBe('first deposit');
    expect(badgeText({ kind: 'deposits', value: 10 })).toBe('10 deposits');
    expect(badgeText({ kind: 'streak', value: 1 })).toBe('1 week in a row with a deposit');
    expect(badgeText({ kind: 'streak', value: 4 })).toBe('4 weeks in a row with a deposit');
    expect(badgeText({ kind: 'no_spend', value: 30 })).toBe('30 days of saving without spending');
    expect(badgeText({ kind: 'goals', value: 3 })).toBe('3 goals reached');
    expect(badgeText({ kind: 'lifetime', value: 10000 })).toBe(`saved ${formatEuro(10000)} in total`);
    expect(badgeText({ kind: 'interests', value: 2 })).toBe('2 interest payments');
  });

  it('bindings of the "savings" source', async () => {
    const k = await addKid('Anna');
    await web('PATCH', `/api/savings/kids/${k.id}`, { goalName: 'Lego', goalCents: 5000 });
    await web('POST', '/api/savings/tx', { kidId: k.id, kind: 'deposit', amountCents: 4250 });
    expect(savingsVars(built.savings.data())).toMatchObject({
      total: 42.5,
      total_text: formatEuro(4250),
      kids: [{ name: 'Anna', balance_text: formatEuro(4250), goal: 'Lego', remaining_text: formatEuro(750), percent: 85, done: false, level: 'Coin collector', level_number: 3, streak: 1 }],
    });
  });
});
