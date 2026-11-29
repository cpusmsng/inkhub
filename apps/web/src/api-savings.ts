import type { PaletteColor } from '@inkhub/protocol';
import { request } from './api';

/** Kids' savings (`/api/savings`). Amounts in cents. */

export type TxKind = 'deposit' | 'withdraw' | 'goal' | 'interest' | 'bonus' | 'adjust';

export interface SavingsTx {
  id: number;
  at: string;
  kind: TxKind;
  kindText: string;
  amountCents: number;
  note: string | null;
  createdBy: string;
}

export interface SavingsKidView {
  id: string;
  name: string;
  color: PaletteColor;
  balanceCents: number;
  goal: { name: string; targetCents: number } | null;
  level: { n: number; name: string; next: { name: string; atCents: number } | null };
  lifetimeCents: number;
  streakWeeks: number;
  badges: { key: string; name: string }[];
  goalsDone: number;
  history: SavingsTx[];
}

export interface SavingsLevel {
  atCents: number;
  name: string;
}

export type BadgeKind = 'deposits' | 'streak' | 'no_spend' | 'goals' | 'lifetime' | 'balance' | 'interests';

export interface BadgeRule {
  key: string;
  name: string;
  kind: BadgeKind;
  /** count, weeks, days or cents (depending on the kind) */
  value: number;
  enabled: boolean;
}

export interface SavingsConfig {
  interestPct: number;
  announce: boolean;
  showMinutes: number;
  /** voice commands (green button): enabled, and the word at the start */
  voiceEnabled: boolean;
  voiceHotword: string;
  levels: SavingsLevel[];
  badges: BadgeRule[];
}

export interface SavingsOverview {
  config: SavingsConfig;
  kids: SavingsKidView[];
  recent: (SavingsTx & { kidName: string })[];
  levels: SavingsLevel[];
  badges: (BadgeRule & { text: string })[];
  badgeKinds: Record<BadgeKind, { label: string; unit: 'count' | 'weeks' | 'days' | 'cents' }>;
  defaults: { levels: SavingsLevel[]; badges: BadgeRule[] };
}

export const savingsApi = {
  overview: () => request<SavingsOverview>('GET', '/api/savings'),
  addTx: (kidId: string, kind: TxKind, amountCents: number, note?: string) =>
    request<{ kid: SavingsKidView; tx: SavingsTx; unlocked: string[] }>('POST', '/api/savings/tx', { kidId, kind, amountCents, note: note || null }),
  deleteTx: (id: number) => request<SavingsKidView>('DELETE', `/api/savings/tx/${id}`),
  setBalance: (kidId: string, balanceCents: number, note?: string) => request<{ kid: SavingsKidView; diffCents: number }>('PUT', `/api/savings/kids/${kidId}/balance`, { balanceCents, note: note || null }),
  addKid: (name: string, color?: PaletteColor) => request<SavingsKidView>('POST', '/api/savings/kids', { name, color }),
  updateKid: (id: string, patch: { name?: string; color?: PaletteColor; goalName?: string | null; goalCents?: number | null }) => request<SavingsKidView>('PATCH', `/api/savings/kids/${id}`, patch),
  removeKid: (id: string) => request<{ ok: true }>('DELETE', `/api/savings/kids/${id}`),
  setConfig: (patch: Partial<SavingsConfig>) => request<SavingsConfig>('PUT', '/api/savings/config', patch),
};

/** `€42`, `€42.50` */
export function euro(cents: number): string {
  const neg = cents < 0;
  const c = Math.abs(cents);
  const whole = Math.floor(c / 100).toLocaleString('en-GB');
  const rest = c % 100;
  return `${neg ? '−' : ''}€${whole}${rest ? `.${String(rest).padStart(2, '0')}` : ''}`;
}

/** "12,5" / "12.50" / "12" → cents; null = invalid */
export function parseEuro(s: string): number | null {
  const t = s.replace(/\s|€/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const c = Math.round(Number(t) * 100);
  return c > 0 ? c : null;
}
