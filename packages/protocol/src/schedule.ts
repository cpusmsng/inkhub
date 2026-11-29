import { z } from 'zod';
import { ClockTime } from './sound.js';

/**
 * Playlist, rules by time and day, and button mapping.
 * A device setting; evaluated by the server (time zone Europe/Berlin).
 */

/** Playlist item: a page and its duration (null = the device interval). */
export const PlaylistItem = z.object({
  pageId: z.string().min(1).max(64),
  durationS: z.number().int().min(60).max(86400).nullable().default(null),
});
export type PlaylistItem = z.infer<typeof PlaylistItem>;

/**
 * Playlist rotation:
 * - `manual`: the page changes only by a button or the web (behaviour before F5),
 * - `wake`: every timer wake-up shows the next page; the item duration = how long
 *   the device sleeps after showing it,
 * - `time`: the page switches after its duration has passed (the device wakes up for it).
 * On USB (`stay`) `wake` behaves like `time`.
 */
export const Rotation = z.enum(['manual', 'wake', 'time']);
export type Rotation = z.infer<typeof Rotation>;

/** ISO weekday: 1 = Monday … 7 = Sunday. */
export const Weekday = z.number().int().min(1).max(7);

/**
 * Rule: on the given days from–to show a page (takes priority over rotation). The window may
 * cross midnight (22:00–02:00 belongs to the day it starts on). `from === to` = all day.
 */
export const ScheduleRule = z.object({
  id: z.string().min(1).max(40),
  days: z.array(Weekday).max(7),
  from: ClockTime,
  to: ClockTime,
  pageId: z.string().min(1).max(64),
  enabled: z.boolean().default(true),
});
export type ScheduleRule = z.infer<typeof ScheduleRule>;

export const MAX_RULES = 30;

// ── buttons ──────────────────────────────────────────────────────────────────
/**
 * `voice` = voice note (push-to-talk, long press only): firmware 0.3.0+ records
 * while the button is held and sends Ogg Opus to `POST /api/device/v1/voice` (docs/PROTOCOL.md).
 */
export const ButtonAction = z.enum(['next', 'prev', 'refresh', 'playlist', 'ack', 'none', 'page', 'webhook', 'voice']);
export type ButtonAction = z.infer<typeof ButtonAction>;

/** What a button does; `page` needs `pageId`, `webhook` sends `tag` in the `eink.button` event. */
export const ButtonBinding = z.object({
  action: ButtonAction,
  pageId: z.string().min(1).max(64).optional(),
  tag: z
    .string()
    .max(40)
    .regex(/^[\w.-]*$/)
    .optional(),
});
export type ButtonBinding = z.infer<typeof ButtonBinding>;

export const BUTTON_KEYS = ['KEY0', 'KEY1', 'KEY2'] as const;
export const PRESS_TYPES = ['short', 'long', 'double'] as const;
type Key = (typeof BUTTON_KEYS)[number];
type Press = (typeof PRESS_TYPES)[number];
export type ButtonMap = Record<Key, Record<Press, ButtonBinding>>;

/** Setting from the DB: only deviations from the defaults, key `KEY0.short`. */
export const ButtonOverrides = z.record(z.string().regex(/^KEY[012]\.(short|long|double)$/), ButtonBinding);
export type ButtonOverrides = z.infer<typeof ButtonOverrides>;

/**
 * Default mapping. Decision 2026-11-08: refresh is on green (KEY0), next
 * page on middle (KEY1) – changes the table from ZADANIE 11.4. "Done" is a double press of green,
 * long press of green is a voice note (push-to-talk, firmware 0.3.0+).
 */
export const DEFAULT_BUTTON_MAP: ButtonMap = {
  KEY2: { short: { action: 'prev' }, long: { action: 'none' }, double: { action: 'none' } },
  KEY1: { short: { action: 'next' }, long: { action: 'playlist' }, double: { action: 'none' } },
  KEY0: { short: { action: 'refresh' }, long: { action: 'voice' }, double: { action: 'ack' } },
};

/** Defaults + deviations; an invalid deviation (e.g. `page` without a page) = the default. */
export function buttonMap(overrides: ButtonOverrides | null | undefined): ButtonMap {
  const out = JSON.parse(JSON.stringify(DEFAULT_BUTTON_MAP)) as ButtonMap;
  for (const [k, b] of Object.entries(overrides ?? {})) {
    const [key, press] = k.split('.') as [Key, Press];
    if (!out[key] || !out[key][press]) continue;
    if (b.action === 'page' && !b.pageId) continue;
    if (b.action === 'voice' && press !== 'long') continue;
    out[key][press] = b;
  }
  return out;
}

/** Buttons whose long press is a voice note (the firmware records accordingly). */
export function voiceKeys(map: ButtonMap): Key[] {
  return BUTTON_KEYS.filter((k) => map[k].long.action === 'voice');
}

export const BUTTON_LABELS: Record<Key, string> = { KEY2: 'Left (KEY2)', KEY1: 'Middle (KEY1)', KEY0: 'Right green (KEY0)' };
export const PRESS_LABELS: Record<Press, string> = { short: 'short press', long: 'long press', double: 'double press' };
export const ACTION_LABELS: Record<ButtonAction, string> = {
  next: 'Next page',
  prev: 'Previous page',
  refresh: 'Refresh now',
  playlist: 'Back to playlist',
  ack: 'Done (board, webhook eink.ack)',
  none: 'Nothing',
  page: 'Show page…',
  webhook: 'Custom webhook (eink.button)',
  voice: 'Voice note (hold and speak)',
};

/** Firmware version "1.2.3" (optionally "-rc1"). */
export const FirmwareVersion = z
  .string()
  .max(32)
  .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
