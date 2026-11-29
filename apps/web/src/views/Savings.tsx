import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, Flame, PiggyBank, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { useAppState } from '../app-state';
import { euro, parseEuro, savingsApi, type BadgeKind, type BadgeRule, type SavingsConfig, type SavingsKidView, type SavingsLevel, type SavingsOverview } from '../api-savings';
import { COLORS, fmtDateTime } from '../format';
import { href } from '../router';
import { Button } from '../ui/Button';
import { Skeleton } from '../ui/Card';
import { Segmented } from '../ui/Choice';
import { Field } from '../ui/Field';
import { askConfirm } from '../ui/imperative';
import { useToast } from '../ui/Toast';
import { VoiceLanguageSetting } from './GeneralSettings';

/**
 * Kids' savings: a parent records what the kids handed over (or spent), and the display shows their
 * piggy banks. Quick entry at the top, kid cards with goals, history; kids and settings (interest,
 * announcements) are changed by an admin.
 */

const QUICK = [100, 200, 500, 1000, 2000];
type QuickKind = 'deposit' | 'withdraw' | 'bonus' | 'set';
const KIND_OPTIONS: { value: QuickKind; label: string }[] = [
  { value: 'deposit', label: 'Saved' },
  { value: 'withdraw', label: 'Spent' },
  { value: 'bonus', label: 'Bonus from us' },
  { value: 'set', label: 'New balance' },
];
const hexOf = (c: string) => COLORS.find((x) => x.id === c)?.hex ?? '#888';

export function Savings() {
  const { isAdmin } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['savings'], queryFn: savingsApi.overview, refetchInterval: 60_000 });
  const kids = q.data?.kids ?? [];
  const [kidId, setKidId] = useState<string | null>(null);
  const [kind, setKind] = useState<QuickKind>('deposit');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  useEffect(() => {
    if (!kidId && kids[0]) setKidId(kids[0].id);
  }, [kids, kidId]);
  const done = () => void qc.invalidateQueries({ queryKey: ['savings'] });

  // a new balance can also be €0
  const cents = kind === 'set' && /^\s*€?\s*0+([.,]0+)?\s*€?\s*$/.test(amount) ? 0 : parseEuro(amount);
  const add = useMutation({
    mutationFn: async () => {
      if (kind === 'set') {
        const r = await savingsApi.setBalance(kidId!, cents!, note.trim());
        return { text: `${r.kid.name}: new balance ${euro(r.kid.balanceCents)}${r.diffCents ? ` (${r.diffCents > 0 ? '+' : ''}${euro(r.diffCents)})` : ' (no change)'}` };
      }
      const r = await savingsApi.addTx(kidId!, kind, cents!, note.trim());
      const base = kind === 'withdraw' ? `${r.kid.name}: −${euro(cents ?? 0)}` : `${r.kid.name}: +${euro(cents ?? 0)}`;
      return { text: `${base}, has ${euro(r.kid.balanceCents)}${r.unlocked.length ? ` · ${r.unlocked.join(' ')}` : ''}` };
    },
    onSuccess: (r) => {
      setAmount('');
      setNote('');
      done();
      toast({ text: r.text, tone: 'ok' });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const submit = (e: FormEvent) => (e.preventDefault(), kidId && cents !== null && !add.isPending && add.mutate());

  return (
    <div className="src-detail">
      <header>
        <h2>Kids' savings</h2>
        <p className="meta">The kids hand you their money, you record it here, and they see their piggy bank on the display. A reached goal, a new level and badges are announced on the board.</p>
      </header>
      {q.isLoading ? (
        <Skeleton h={160} />
      ) : !kids.length ? (
        <div className="sv-empty">
          <PiggyBank size={36} strokeWidth={1.5} aria-hidden />
          <p>{isAdmin ? 'First add kids (below, under Kids).' : 'No kids are set up for savings yet – ask an admin.'}</p>
        </div>
      ) : (
        <>
          <form className="sv-quick ui-card" onSubmit={submit} aria-label="Record a transaction">
            <div className="sv-kids-pick" role="radiogroup" aria-label="Kid">
              {kids.map((k) => (
                <button key={k.id} type="button" role="radio" aria-checked={k.id === kidId} className="sv-kid-chip" onClick={() => setKidId(k.id)}>
                  <i style={{ background: hexOf(k.color) }} aria-hidden />
                  {k.name}
                  <span className="meta tnum">{euro(k.balanceCents)}</span>
                </button>
              ))}
            </div>
            <Segmented label="Kind" value={kind} onChange={setKind} options={KIND_OPTIONS} />
            <div className="sv-amount">
              <Field label="Amount (€)">
                {(id) => <input id={id} className="ui-input sv-amount-input tnum" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="5" />}
              </Field>
              <div className="sv-quick-chips" aria-label="Quick amount">
                {QUICK.map((c) => (
                  <button key={c} type="button" className="ui-chip" onClick={() => setAmount(String(c / 100))}>
                    {euro(c)}
                  </button>
                ))}
              </div>
            </div>
            <Field label="Note (optional)">{(id) => <input id={id} className="ui-input" maxLength={80} value={note} onChange={(e) => setNote(e.target.value)} placeholder={kind === 'withdraw' ? 'chocolate' : 'pocket money, from grandma…'} />}</Field>
            <div>
              <Button type="submit" variant="primary" disabled={!kidId || cents === null || add.isPending}>
                {kind === 'withdraw' ? 'Record withdrawal' : kind === 'set' ? 'Record new balance' : 'Record deposit'}
                {cents ? ` ${euro(cents)}` : ''}
              </Button>
            </div>
          </form>

          <div className="sv-cards">
            {kids.map((k) => (
              <KidCard key={k.id} k={k} onChanged={done} />
            ))}
          </div>

          <h3 className="src-h3">Recent transactions</h3>
          {(q.data?.recent.length ?? 0) === 0 ? (
            <p className="meta">Nothing yet.</p>
          ) : (
            <ul className="src-log">
              {q.data!.recent.map((t) => (
                <li key={t.id}>
                  <span className={`tnum sv-amt ${t.amountCents < 0 ? 'neg' : 'pos'}`}>{t.amountCents < 0 ? euro(t.amountCents) : `+${euro(t.amountCents)}`}</span>
                  <span className="grow">
                    <strong>{t.kidName}</strong>
                    <span className="meta"> · {t.kindText}{t.note ? ` · ${t.note}` : ''}</span>
                  </span>
                  <span className="meta">{fmtDateTime(t.at)}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="Delete transaction"
                    icon={<Trash2 size={14} strokeWidth={1.8} />}
                    onClick={async () => {
                      if (!(await askConfirm({ title: 'Delete transaction?', body: `${t.kidName}: ${euro(t.amountCents)} (${t.kindText}). Badges the kid already earned stay.` }))) return;
                      try {
                        await savingsApi.deleteTx(t.id);
                        done();
                      } catch (e) {
                        toast({ text: (e as Error).message, tone: 'error' });
                      }
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {isAdmin && <KidsAdmin kids={kids} onChanged={done} />}
      {isAdmin && q.data && <SavingsSettings config={q.data.config} onChanged={done} />}
      {!isAdmin && q.data?.config.voiceEnabled && (
        <>
          <h3 className="src-h3">By voice from the green button</h3>
          <VoiceHelp hotword={q.data.config.voiceHotword} />
        </>
      )}
      {q.data && (isAdmin ? <RulesEditor data={q.data} onChanged={done} /> : <GameRules levels={q.data.levels} badges={q.data.badges} />)}
      <p className="meta">
        On the display: add the <strong>Savings</strong> element to a page (editor → Household), or create a page from the "Savings" template. After a deposit, the savings page shows itself for a few minutes. Hermes writes via <code>POST /api/ext/v1/savings</code> (<a href={href('sources', 'hermes')}>Hermes</a>).
      </p>
    </div>
  );
}

function KidCard({ k, onChanged }: { k: SavingsKidView; onChanged: () => void }) {
  const toast = useToast();
  const [goalName, setGoalName] = useState(k.goal?.name ?? '');
  const [goalAmount, setGoalAmount] = useState(k.goal ? String(k.goal.targetCents / 100) : '');
  const [editing, setEditing] = useState(false);
  const pct = k.goal ? Math.min(100, Math.round((100 * k.balanceCents) / k.goal.targetCents)) : k.level.next ? Math.min(100, Math.round((100 * k.lifetimeCents) / k.level.next.atCents)) : 100;
  const reached = !!k.goal && k.balanceCents >= k.goal.targetCents;
  const saveGoal = async (e: FormEvent) => {
    e.preventDefault();
    const c = parseEuro(goalAmount);
    if (goalName.trim() && !c) return toast({ text: 'Enter the goal amount', tone: 'error' });
    try {
      await savingsApi.updateKid(k.id, goalName.trim() ? { goalName: goalName.trim(), goalCents: c } : { goalName: null, goalCents: null });
      setEditing(false);
      onChanged();
    } catch (err) {
      toast({ text: (err as Error).message, tone: 'error' });
    }
  };
  const bought = async () => {
    if (!k.goal) return;
    if (!(await askConfirm({ title: `${k.goal.name} bought?`, body: `${euro(k.goal.targetCents)} leaves the piggy bank and ${k.name} gets a badge for the reached goal. Then a new goal can be picked.`, confirmLabel: 'Yes, bought' }))) return;
    try {
      const r = await savingsApi.addTx(k.id, 'goal', k.goal.targetCents);
      onChanged();
      toast({ text: r.unlocked.length ? r.unlocked.join(' ') : `${k.name}: goal reached`, tone: 'ok' });
    } catch (err) {
      toast({ text: (err as Error).message, tone: 'error' });
    }
  };
  return (
    <article className="sv-card ui-card" style={{ ['--kid' as string]: hexOf(k.color) }}>
      <header>
        <h4>{k.name}</h4>
        <span className="sv-level">{k.level.name}</span>
      </header>
      <div className="sv-balance tnum">{euro(k.balanceCents)}</div>
      <div className="sv-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={k.goal ? `Goal ${k.goal.name}` : 'To the next level'}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <p className="meta">
        {k.goal
          ? reached
            ? `${k.goal.name}: saved up!`
            : `${k.goal.name}: ${euro(k.goal.targetCents - k.balanceCents)} to go (${pct} %)`
          : k.level.next
            ? `No goal · ${euro(Math.max(0, k.level.next.atCents - k.lifetimeCents))} to level ${k.level.next.name}`
            : 'Top level!'}
      </p>
      <div className="sv-stats">
        {k.streakWeeks > 0 && (
          <span title="Weeks in a row with a deposit">
            <Flame size={14} strokeWidth={1.8} aria-hidden /> streak {k.streakWeeks}
          </span>
        )}
        <span title={k.badges.map((b) => b.name).join(', ') || 'No badges yet'}>
          <Award size={14} strokeWidth={1.8} aria-hidden /> {k.badges.length} {k.badges.length === 1 ? 'badge' : 'badges'}
        </span>
      </div>
      {k.badges.length > 0 && (
        <ul className="sv-badges" aria-label="Badges">
          {k.badges.map((b) => (
            <li key={b.key}>{b.name}</li>
          ))}
        </ul>
      )}
      {editing ? (
        <form className="sv-goal" onSubmit={saveGoal}>
          <input className="ui-input" aria-label="Goal name" maxLength={40} value={goalName} onChange={(e) => setGoalName(e.target.value)} placeholder="Lego fire station" />
          <input className="ui-input tnum" aria-label="Goal amount in euros" inputMode="decimal" value={goalAmount} onChange={(e) => setGoalAmount(e.target.value)} placeholder="50" />
          <Button size="sm" type="submit" variant="primary">
            Save
          </Button>
        </form>
      ) : (
        <div className="sv-actions">
          <Button size="sm" onClick={() => setEditing(true)}>
            {k.goal ? 'Change goal' : 'Set a goal'}
          </Button>
          {reached && (
            <Button size="sm" variant="primary" onClick={() => void bought()}>
              Bought!
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

function KidsAdmin({ kids, onChanged }: { kids: SavingsKidView[]; onChanged: () => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const add = useMutation({ mutationFn: () => savingsApi.addKid(name.trim()), onSuccess: () => (setName(''), onChanged()), onError: (e: Error) => toast({ text: e.message, tone: 'error' }) });
  return (
    <>
      <h3 className="src-h3">Kids</h3>
      <ul className="src-log">
        {kids.map((k) => (
          <li key={k.id}>
            <span className="grow">{k.name}</span>
            <select
              className="ui-input sv-color"
              aria-label={`Color for ${k.name}`}
              value={k.color}
              onChange={async (e) => {
                await savingsApi.updateKid(k.id, { color: e.target.value as SavingsKidView['color'] });
                onChanged();
              }}
            >
              {COLORS.filter((c) => c.id !== 'white').map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (!(await askConfirm({ title: `Remove ${k.name} from savings?`, body: 'They disappear from the display; the transaction history stays in the database.', confirmLabel: 'Remove' }))) return;
                await savingsApi.removeKid(k.id);
                onChanged();
              }}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <form className="src-inline" onSubmit={(e) => (e.preventDefault(), name.trim() && add.mutate())}>
        <Field label="Kid's name" className="grow">
          {(id) => <input id={id} className="ui-input" maxLength={20} value={name} onChange={(e) => setName(e.target.value)} placeholder="Anna" />}
        </Field>
        <Button type="submit" icon={<Plus size={16} strokeWidth={1.8} />} disabled={!name.trim() || add.isPending || kids.length >= 6}>
          Add
        </Button>
      </form>
    </>
  );
}

function SavingsSettings({ config, onChanged }: { config: SavingsConfig; onChanged: () => void }) {
  const toast = useToast();
  const [pct, setPct] = useState(String(config.interestPct));
  const save = async (patch: Partial<typeof config>) => {
    try {
      await savingsApi.setConfig(patch);
      onChanged();
      toast({ text: 'Saved' });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error' });
    }
  };
  return (
    <>
      <h3 className="src-h3">Rules of the game</h3>
      <form
        className="src-inline"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(pct.replace(',', '.'));
          if (Number.isFinite(n) && n >= 0 && n <= 10) void save({ interestPct: n });
        }}
      >
        <Field label="Interest from parents (% per month)" className="grow">
          {(id) => <input id={id} className="ui-input tnum" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} />}
        </Field>
        <Button type="submit">Save</Button>
      </form>
      <p className="meta">Paid on the 1st of the month from the current balance (e.g. 5 % of €40 = €2). The kids see that the longer they save, the faster the money grows. 0 = off.</p>
      <label className="check">
        <input type="checkbox" checked={config.announce} onChange={(e) => void save({ announce: e.target.checked })} /> Announcements on the board (goal reached, new level, badge)
      </label>
      <label className="check">
        <input type="checkbox" checked={config.showMinutes > 0} onChange={(e) => void save({ showMinutes: e.target.checked ? 10 : 0 })} /> Show savings on the display after a deposit (10 min)
      </label>
      <VoiceSettings config={config} save={save} />
    </>
  );
}

/** Voice commands: on/off, a custom word at the start, help. */
function VoiceSettings({ config, save }: { config: SavingsConfig; save: (patch: Partial<SavingsConfig>) => Promise<void> }) {
  const [hw, setHw] = useState(config.voiceHotword);
  useEffect(() => setHw(config.voiceHotword), [config.voiceHotword]);
  return (
    <>
      <h3 className="src-h3">By voice from the green button</h3>
      <label className="check">
        <input type="checkbox" checked={config.voiceEnabled} onChange={(e) => void save({ voiceEnabled: e.target.checked })} /> Record savings with a voice note
      </label>
      {config.voiceEnabled && (
        <>
          <form className="src-inline" onSubmit={(e) => (e.preventDefault(), hw.trim().length >= 2 && void save({ voiceHotword: hw.trim() }))}>
            <Field label="Word at the start (hotword)" className="grow">
              {(id) => <input id={id} className="ui-input" maxLength={30} value={hw} onChange={(e) => setHw(e.target.value)} placeholder="savings" />}
            </Field>
            <Button type="submit" disabled={hw.trim().length < 2 || hw.trim() === config.voiceHotword}>
              Save
            </Button>
          </form>
          <VoiceLanguageSetting />
          <VoiceHelp hotword={config.voiceHotword} />
        </>
      )}
    </>
  );
}

/** Short help (everyone sees it, not just admins). */
export function VoiceHelp({ hotword }: { hotword: string }) {
  const hw = hotword.charAt(0).toUpperCase() + hotword.slice(1);
  return (
    <div className="sv-voice-help">
      <p>
        <strong>How it works:</strong> hold the green button on the display, wait for the beep and say <strong>"{hw}"</strong> first, then what to do, the name and the amount. Let go of the button when you finish.
      </p>
      <ul>
        <li>
          "{hw}, <strong>add</strong> 5 euros to Ben." – deposit (also "give", "plus")
        </li>
        <li>
          "{hw}, <strong>take</strong> 3.50 from Anna." – withdrawal (also "subtract", "minus", "spent")
        </li>
        <li>
          "{hw}, <strong>new balance</strong> Anna 42 euros." or "{hw}, Anna <strong>has</strong> 42 euros." – corrects the piggy bank balance (does not count toward levels and badges)
        </li>
      </ul>
      <p className="meta">
        The name can also be possessive ("Anna's"), the amount in digits or words up to 999 euros, with cents too ("3 euros 50 cents"). The display shows the result on the savings page; if you don't have one, a confirmation goes to the board. Whatever the server does not understand, it writes to the board along with what it heard. A voice note without the word "{hotword}" at the start goes to the board as usual.
      </p>
    </div>
  );
}

function GameRules({ levels, badges }: { levels: { atCents: number; name: string }[]; badges: { key: string; name: string; text: string }[] }) {
  return (
    <details className="sv-rules">
      <summary>Levels and badges</summary>
      <div className="sv-rules-grid">
        <div>
          <h4>Levels (by everything the kid has ever saved)</h4>
          <ol>
            {levels.map((l) => (
              <li key={l.name}>
                {l.name} <span className="meta">from {euro(l.atCents)}</span>
              </li>
            ))}
          </ol>
        </div>
        <div>
          <h4>Badges</h4>
          <ul>
            {badges.map((b) => (
              <li key={b.key}>
                {b.name} <span className="meta">– {b.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </details>
  );
}

// ── levels and badges (admin) ─────────────────────────────────────────
/** rule value in the field: cents as euros, otherwise a whole number */
const ruleInput = (b: { kind: BadgeKind; value: number }, unit: string) => (unit === 'cents' ? String(b.value / 100) : String(b.value));
const UNIT_SUFFIX: Record<string, string> = { count: '×', weeks: 'wk', days: 'days', cents: '€' };

function RulesEditor({ data, onChanged }: { data: SavingsOverview; onChanged: () => void }) {
  const toast = useToast();
  const [levels, setLevels] = useState<(SavingsLevel & { raw: string })[]>([]);
  const [badges, setBadges] = useState<(BadgeRule & { raw: string })[]>([]);
  const [dirty, setDirty] = useState(false);
  const load = (l: SavingsLevel[], b: BadgeRule[]) => {
    setLevels(l.map((x) => ({ ...x, raw: String(x.atCents / 100) })));
    setBadges(b.map((x) => ({ key: x.key, name: x.name, kind: x.kind, value: x.value, enabled: x.enabled, raw: ruleInput(x, data.badgeKinds[x.kind].unit) })));
  };
  useEffect(() => {
    if (!dirty) load(data.levels, data.badges);
  }, [data.levels, data.badges]);
  const touch = () => setDirty(true);

  const save = async () => {
    const lv: SavingsLevel[] = [];
    for (const [i, l] of levels.entries()) {
      const c = i === 0 ? 0 : parseEuro(l.raw);
      if (!l.name.trim() || c === null) return toast({ text: `Level ${i + 1}: name or amount missing`, tone: 'error' });
      lv.push({ name: l.name.trim(), atCents: c });
    }
    const bd: BadgeRule[] = [];
    for (const b of badges) {
      const unit = data.badgeKinds[b.kind].unit;
      const v = unit === 'cents' ? parseEuro(b.raw) : /^\d+$/.test(b.raw.trim()) ? Number(b.raw) : null;
      if (!b.name.trim() || !v) return toast({ text: `Badge "${b.name || '?'}": name or threshold missing`, tone: 'error' });
      bd.push({ key: b.key, name: b.name.trim(), kind: b.kind, value: v, enabled: b.enabled });
    }
    try {
      await savingsApi.setConfig({ levels: lv, badges: bd });
      setDirty(false);
      onChanged();
      toast({ text: 'Rules saved – levels recalculated, earned badges are awarded right away', tone: 'ok' });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error' });
    }
  };
  const reset = async () => {
    if (!(await askConfirm({ title: 'Restore default levels and badges?', body: 'Custom names and thresholds are overwritten. Badges the kids already earned stay.', confirmLabel: 'Restore' }))) return;
    load(data.defaults.levels, data.defaults.badges);
    setDirty(true);
  };

  return (
    <details className="sv-rules" open={dirty || undefined}>
      <summary>Levels and badges (edit)</summary>
      <div className="sv-rules-edit">
        <div>
          <h4>Levels by the total amount saved</h4>
          <ol className="sv-edit-list">
            {levels.map((l, i) => (
              <li key={i}>
                <input className="ui-input" aria-label={`Level ${i + 1} name`} maxLength={24} value={l.name} onChange={(e) => (setLevels(levels.map((x, j) => (j === i ? { ...x, name: e.target.value } : x))), touch())} />
                <span className="meta">from</span>
                <input
                  className="ui-input tnum sv-num"
                  aria-label={`Amount for level ${i + 1} in euros`}
                  inputMode="decimal"
                  disabled={i === 0}
                  value={i === 0 ? '0' : l.raw}
                  onChange={(e) => (setLevels(levels.map((x, j) => (j === i ? { ...x, raw: e.target.value } : x))), touch())}
                />
                <span className="meta">€</span>
                <Button size="sm" variant="ghost" aria-label="Remove level" disabled={i === 0 || levels.length <= 2} icon={<Trash2 size={14} strokeWidth={1.8} />} onClick={() => (setLevels(levels.filter((_, j) => j !== i)), touch())} />
              </li>
            ))}
          </ol>
          <Button size="sm" icon={<Plus size={14} strokeWidth={1.8} />} disabled={levels.length >= 15} onClick={() => (setLevels([...levels, { name: '', atCents: 0, raw: '' }]), touch())}>
            Add level
          </Button>
          <p className="meta">The first level starts at €0. Levels are sorted by amount when saved.</p>
        </div>
        <div>
          <h4>Badges</h4>
          <ul className="sv-edit-list">
            {badges.map((b, i) => {
              const unit = data.badgeKinds[b.kind].unit;
              const set = (patch: Partial<BadgeRule & { raw: string }>) => (setBadges(badges.map((x, j) => (j === i ? { ...x, ...patch } : x))), touch());
              return (
                <li key={b.key} className={b.enabled ? '' : 'off'}>
                  <input type="checkbox" aria-label={`Enable badge ${b.name}`} checked={b.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
                  <input className="ui-input" aria-label="Badge name" maxLength={30} value={b.name} onChange={(e) => set({ name: e.target.value })} />
                  <select className="ui-input sv-kind" aria-label="Rule" value={b.kind} onChange={(e) => set({ kind: e.target.value as BadgeKind, raw: '' })}>
                    {Object.entries(data.badgeKinds).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                  <span className="meta">≥</span>
                  <input className="ui-input tnum sv-num" aria-label="Threshold" inputMode={unit === 'cents' ? 'decimal' : 'numeric'} value={b.raw} onChange={(e) => set({ raw: e.target.value })} />
                  <span className="meta">{UNIT_SUFFIX[unit]}</span>
                  <Button size="sm" variant="ghost" aria-label="Remove badge" icon={<Trash2 size={14} strokeWidth={1.8} />} onClick={() => (setBadges(badges.filter((_, j) => j !== i)), touch())} />
                </li>
              );
            })}
          </ul>
          <Button
            size="sm"
            icon={<Plus size={14} strokeWidth={1.8} />}
            disabled={badges.length >= 30}
            onClick={() => (setBadges([...badges, { key: `b_${Date.now().toString(36)}`, name: '', kind: 'deposits', value: 1, enabled: true, raw: '' }]), touch())}
          >
            Add badge
          </Button>
          <p className="meta">A disabled badge is hidden from the kids (it comes back when enabled). A lowered threshold awards it right away to those who already meet it.</p>
        </div>
      </div>
      <div className="sv-rules-actions">
        <Button variant="primary" disabled={!dirty} onClick={() => void save()}>
          Save rules
        </Button>
        <Button variant="ghost" onClick={() => void reset()}>
          Defaults
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => (load(data.levels, data.badges), setDirty(false))}>
            Discard changes
          </Button>
        )}
      </div>
    </details>
  );
}
