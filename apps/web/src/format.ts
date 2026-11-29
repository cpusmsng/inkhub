import type { Color, MessageStatus } from './api';

export const fmtTime = (iso: string | null | undefined) =>
  iso ? new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' }).format(new Date(iso)) : '–';

export const fmtDateTime = (iso: string | null | undefined) =>
  iso ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)) : '–';

export const COLORS: { id: Color; label: string; hex: string }[] = [
  { id: 'black', label: 'black', hex: '#191e21' },
  { id: 'white', label: 'white', hex: '#e8e8e8' },
  { id: 'yellow', label: 'yellow', hex: '#efde44' },
  { id: 'red', label: 'red', hex: '#b21318' },
  { id: 'blue', label: 'blue', hex: '#2157ba' },
  { id: 'green', label: 'green', hex: '#125f20' },
];

/** Delivery status: Sent → Waiting for device → Shown at HH:MM → Done. */
export function statusLabel(s: MessageStatus, shownAt: string | null, eta?: string): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  switch (s) {
    case 'sent':
      return { text: 'Scheduled', tone: 'muted' };
    case 'waiting':
      return { text: eta ? `Waiting for device · ${eta}` : 'Waiting for device', tone: 'warn' };
    case 'shown':
      return { text: `Shown at ${fmtTime(shownAt)}`, tone: 'ok' };
    case 'acked':
      return { text: 'Done', tone: 'ok' };
    case 'expired':
      return { text: shownAt ? `Ended (shown at ${fmtTime(shownAt)})` : 'Ended', tone: 'muted' };
    case 'canceled':
      return { text: 'Canceled', tone: 'muted' };
  }
}
