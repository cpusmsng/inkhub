import { z } from 'zod';
import { DitherAlgorithm } from './scene.js';
import { PaletteColor } from './palette.js';
import { SoundChoice } from './sound.js';

/**
 * Ext API for Hermes and machines (docs/API-EXT.md) and the same bodies for the web.
 * One service on the server, the only difference is authentication.
 */

export const BOARD_MAX_ACTIVE = 6;
export const BOARD_TEXT_MAX = 600;
export const MESSAGE_TEXT_MAX = 600;

export const BoardPost = z.object({
  text: z.string().trim().min(1).max(BOARD_TEXT_MAX),
  sender: z.string().trim().min(1).max(40).optional(),
  title: z.string().trim().max(80).nullable().optional(),
  sound: SoundChoice.optional(),
});
export type BoardPost = z.infer<typeof BoardPost>;

/** How long a temporary takeover of the display lasts. */
export const DurationFields = z.object({
  duration_min: z.coerce.number().int().min(1).max(1440).optional(),
  /** evening = until 21:00, ack = until marked as done (green double press), manual = until someone cancels it */
  until: z.enum(['evening', 'ack', 'manual']).optional(),
  starts_at: z.iso.datetime({ offset: true }).optional(),
  beep: z.union([z.boolean(), z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')]).optional(),
  /** sound when shown: a jingle, `none`, or nothing = per the device setting */
  sound: SoundChoice.optional(),
});
export type DurationFields = z.infer<typeof DurationFields>;

export const MessageTemplate = z.enum(['plain', 'important', 'notice', 'reminder']);
export type MessageTemplate = z.infer<typeof MessageTemplate>;

/** Look of a full-screen text message. */
export const TextMessageSpec = z.object({
  text: z.string().trim().min(1).max(MESSAGE_TEXT_MAX),
  template: MessageTemplate.default('plain'),
  color: PaletteColor.default('black'),
  background: PaletteColor.default('white'),
  align: z.enum(['left', 'center']).default('center'),
  /** auto = the largest font that fits (18–120 px) */
  size: z.union([z.literal('auto'), z.number().int().min(12).max(200)]).default('auto'),
  author: z.string().max(80).optional(),
});
export type TextMessageSpec = z.infer<typeof TextMessageSpec>;
export type TextMessageSpecInput = z.input<typeof TextMessageSpec>;

export const ShowText = TextMessageSpec.omit({ author: true }).extend(DurationFields.shape);
export const ShowPage = z.object({ page: z.string().trim().min(1).max(120) }).extend(DurationFields.shape);
export const ShowPost = z.union([ShowPage, ShowText]);
export type ShowPost = z.infer<typeof ShowPost>;

export const ImageOptions = z
  .object({
    fit: z.enum(['cover', 'contain']).default('cover'),
    dither: DitherAlgorithm.default('floyd-steinberg'),
    caption: z.string().trim().max(120).optional(),
  })
  .extend(DurationFields.shape);
export type ImageOptions = z.infer<typeof ImageOptions>;

export const ImageJsonPost = ImageOptions.extend({
  url: z.url({ protocol: /^https$/ }).optional(),
  base64: z.string().max(28_000_000).optional(),
}).refine((v) => !!v.url !== !!v.base64, { message: 'Provide exactly one of the fields url or base64' });

export const StepsPerson = z.object({
  name: z.string().trim().min(1).transform((s) => s.slice(0, 20)),
  steps: z.coerce.number().transform((n) => Math.max(0, Math.floor(n))),
  goal: z.coerce
    .number()
    .optional()
    .transform((n) => Math.max(1, Math.floor(n ?? 10000))),
});
export const StepsPost = z.object({ people: z.array(z.unknown()).transform((arr) => arr.slice(0, 6)) }).transform((v) => ({
  people: v.people.map((p) => StepsPerson.safeParse(p)).flatMap((r) => (r.success ? [r.data] : [])),
}));
export type StepsPerson = z.infer<typeof StepsPerson>;

export const MessageStatus = z.enum(['sent', 'waiting', 'shown', 'acked', 'expired', 'canceled']);
export type MessageStatus = z.infer<typeof MessageStatus>;

export interface DisplayEta {
  immediate: boolean;
  at: string | null;
  text: string;
}

export const WebhookEvent = z.enum(['eink.ack', 'eink.button', 'device.battery_low', 'device.battery_warning', 'device.offline', 'device.online', 'device.ota', 'connector.reauth']);
export type WebhookEvent = z.infer<typeof WebhookEvent>;
