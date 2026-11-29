import { z } from 'zod';

/**
 * Sounds for new information on the display. The server sends the melody as a list of tones
 * (`feedback.tune`), the firmware just plays it on the buzzer – so a new jingle does not need
 * new firmware. The web plays a preview via WebAudio from the same tones.
 *
 * Tone = [frequency Hz (0 = pause), length ms]. The E1002 piezo buzzer is loudest
 * around 2–3 kHz, so the melodies are in higher octaves.
 */

export type Note = readonly [hz: number, ms: number];

const C6 = 1047, E6 = 1319, Eb6 = 1245, G6 = 1568, A6 = 1760, B6 = 1976;
const C7 = 2093, E7 = 2637, F7 = 2794;

export const JINGLES = {
  ding: { label: 'Ding', notes: [[C7, 260]] },
  dingdong: { label: 'Doorbell (ding-dong)', notes: [[G6, 360], [0, 40], [Eb6, 520]] },
  chime: { label: 'Rising tones', notes: [[C6, 140], [E6, 140], [G6, 140], [C7, 320]] },
  notify: { label: 'Double beep', notes: [[E7, 80], [0, 70], [E7, 80]] },
  melody: { label: 'Melody', notes: [[G6, 150], [A6, 150], [B6, 150], [C7, 150], [B6, 150], [C7, 380]] },
  bubble: { label: 'Bubble', notes: [[1200, 30], [1450, 30], [1700, 30], [1950, 30], [2200, 30], [2450, 30], [2700, 60]] },
  fanfare: { label: 'Fanfare', notes: [[G6, 120], [0, 20], [G6, 120], [0, 20], [G6, 120], [C7, 420], [0, 60], [A6, 150], [C7, 480]] },
  alert: {
    label: 'Urgent',
    notes: [[F7, 120], [0, 80], [F7, 120], [0, 80], [F7, 120], [0, 260], [F7, 120], [0, 80], [F7, 120], [0, 80], [F7, 120]],
  },
} as const satisfies Record<string, { label: string; notes: readonly Note[] }>;

export type JingleId = keyof typeof JINGLES;
export const JINGLE_IDS = Object.keys(JINGLES) as JingleId[];
export const JingleId = z.enum(JINGLE_IDS as [JingleId, ...JingleId[]]);
/** Sound choice: a jingle or silence. */
export const SoundChoice = z.union([JingleId, z.literal('none')]);
export type SoundChoice = z.infer<typeof SoundChoice>;

/** Melody for the firmware: max. 32 tones, max. ~5 s in total. */
export const Tune = z
  .array(z.tuple([z.number().int().min(0).max(8000), z.number().int().min(10).max(2000)]))
  .max(32)
  .refine((t) => t.reduce((s, [, ms]) => s + ms, 0) <= 5000, 'The melody is longer than 5 s');
export type Tune = z.infer<typeof Tune>;

export function tuneOf(id: SoundChoice | null | undefined): Tune | null {
  if (!id || id === 'none') return null;
  return JINGLES[id].notes.map(([hz, ms]) => [hz, ms] as [number, number]);
}

/** Time "HH:MM" (quiet hours). */
export const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Is `hhmm` in the interval [from, to)? The interval may cross midnight (22:00–07:00). */
export function inQuietHours(hhmm: string, from: string, to: string): boolean {
  if (from === to) return false;
  return from < to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}
