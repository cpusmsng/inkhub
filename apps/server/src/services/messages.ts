import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { TextMessageSpec, type DitherAlgorithm, type DurationFields, type MessageStatus, type TextMessageSpecInput } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { Clock } from './display.js';

/**
 * Full-screen messages (text, image, page). They take over the display for a while,
 * then the board or the playlist comes back. The newest active one wins.
 */

export type MessageRow = typeof schema.messages.$inferSelect;
export type MessageKind = 'text' | 'image' | 'page';

export interface ImageSpec {
  imageId: string;
  fit: 'cover' | 'contain';
  dither: DitherAlgorithm;
  caption: string | null;
}
export interface PageSpec {
  pageId: string;
}

export const DEFAULT_DURATION_MIN = 60;
const EVENING_HOUR = 21;

function offsetMinutes(d: Date, timeZone: string): number {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(d))
    p[x.type] = x.value;
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return Math.round((asUtc - d.getTime()) / 60000);
}

/** Today in zone `timeZone` at hh:mm (as a UTC Date). */
export function zonedTime(base: Date, timeZone: string, hour: number, minute = 0): Date {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(base)) p[x.type] = x.value;
  const guess = Date.UTC(+p.year!, +p.month! - 1, +p.day!, hour, minute);
  return new Date(guess - offsetMinutes(new Date(guess), timeZone) * 60000);
}

/** End from the duration. null = no end (until done or canceled). */
export function computeEnd(start: Date, d: Pick<DurationFields, 'duration_min' | 'until'>, timeZone: string): { endsAt: Date | null; untilAck: boolean } {
  if (d.until === 'ack') return { endsAt: null, untilAck: true };
  if (d.until === 'manual') return { endsAt: null, untilAck: false };
  if (d.until === 'evening') {
    const evening = zonedTime(start, timeZone, EVENING_HOUR);
    // "until evening" sent in the evening: at least an hour
    const min = new Date(start.getTime() + 60 * 60_000);
    return { endsAt: evening > min ? evening : min, untilAck: false };
  }
  return { endsAt: new Date(start.getTime() + (d.duration_min ?? DEFAULT_DURATION_MIN) * 60_000), untilAck: false };
}

export interface MessageDto {
  id: string;
  kind: MessageKind;
  title: string;
  author: string;
  source: string;
  created_at: string;
  starts_at: string;
  ends_at: string | null;
  until_ack: boolean;
  beep: boolean;
  sound: string | null;
  status: MessageStatus;
  shown_at: string | null;
  acked_at: string | null;
  canceled_at: string | null;
  spec: unknown;
}

export interface MessageHooks {
  changed: () => void;
}

export class MessageService {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    private readonly timeZone: string,
    private readonly hooks: MessageHooks,
  ) {}

  status(m: MessageRow, at = this.now()): MessageStatus {
    if (m.canceledAt) return 'canceled';
    if (m.ackedAt) return 'acked';
    if (m.endsAt && Date.parse(m.endsAt) <= at.getTime()) return 'expired';
    if (Date.parse(m.startsAt) > at.getTime()) return 'sent';
    return m.shownAt ? 'shown' : 'waiting';
  }

  toDto(m: MessageRow): MessageDto {
    return {
      id: m.id,
      kind: m.kind as MessageKind,
      title: m.title,
      author: m.author,
      source: m.source,
      created_at: m.createdAt,
      starts_at: m.startsAt,
      ends_at: m.endsAt,
      until_ack: m.untilAck,
      beep: m.beep,
      sound: m.sound,
      status: this.status(m),
      shown_at: m.shownAt,
      acked_at: m.ackedAt,
      canceled_at: m.canceledAt,
      spec: JSON.parse(m.spec),
    };
  }

  create(
    kind: MessageKind,
    spec: TextMessageSpecInput | ImageSpec | PageSpec,
    o: DurationFields & { title: string; author: string; source: string },
  ): MessageRow {
    const created = this.now();
    const start = o.starts_at ? new Date(o.starts_at) : created;
    const startsAt = start < created ? created : start;
    const { endsAt, untilAck } = computeEnd(startsAt, o, this.timeZone);
    const stored = kind === 'text' ? TextMessageSpec.parse({ ...(spec as TextMessageSpecInput), author: o.author }) : spec;
    const row = this.db
      .insert(schema.messages)
      .values({
        id: `m_${randomBytes(9).toString('base64url')}`,
        kind,
        title: o.title.slice(0, 120),
        spec: JSON.stringify(stored),
        author: o.author.slice(0, 80),
        source: o.source,
        createdAt: created.toISOString(),
        startsAt: startsAt.toISOString(),
        endsAt: endsAt?.toISOString() ?? null,
        untilAck,
        beep: o.beep === true,
        sound: o.sound ?? null,
      })
      .returning()
      .get();
    this.hooks.changed();
    return row;
  }

  get(id: string): MessageRow | null {
    return this.db.select().from(schema.messages).where(eq(schema.messages.id, id)).get() ?? null;
  }

  list(limit: number): MessageRow[] {
    return this.db.select().from(schema.messages).orderBy(desc(schema.messages.createdAt)).limit(limit).all();
  }

  /** Active message: started, not ended, neither canceled nor done; the newest wins. */
  active(at = this.now()): MessageRow | null {
    const iso = at.toISOString();
    const rows = this.db
      .select()
      .from(schema.messages)
      .where(and(isNull(schema.messages.canceledAt), isNull(schema.messages.ackedAt)))
      .orderBy(desc(schema.messages.startsAt), desc(schema.messages.createdAt))
      .all();
    return rows.find((m) => m.startsAt <= iso && (!m.endsAt || m.endsAt > iso)) ?? null;
  }

  /** The next moment a message starts or ends (device wake-up). */
  nextBoundary(at = this.now()): Date | null {
    const iso = at.toISOString();
    let best: string | null = null;
    for (const m of this.db.select().from(schema.messages).where(and(isNull(schema.messages.canceledAt), isNull(schema.messages.ackedAt))).all()) {
      for (const t of [m.startsAt, m.endsAt]) if (t && t > iso && (!best || t < best)) best = t;
    }
    return best ? new Date(best) : null;
  }

  cancel(id: string, by: string): MessageRow | null {
    const m = this.get(id);
    if (!m) return null;
    if (!m.canceledAt && !m.ackedAt) {
      this.db.update(schema.messages).set({ canceledAt: this.now().toISOString(), canceledBy: by }).where(eq(schema.messages.id, id)).run();
      this.hooks.changed();
    }
    return this.get(id);
  }

  /** The ack action (green button double press): marks all currently active messages as done (including those with a duration). */
  ackActive(): MessageRow[] {
    const at = this.now();
    const iso = at.toISOString();
    const rows = this.db
      .select()
      .from(schema.messages)
      .where(and(isNull(schema.messages.canceledAt), isNull(schema.messages.ackedAt)))
      .all()
      .filter((m) => m.startsAt <= iso && (!m.endsAt || m.endsAt > iso));
    for (const m of rows) this.db.update(schema.messages).set({ ackedAt: iso }).where(eq(schema.messages.id, m.id)).run();
    if (rows.length) this.hooks.changed();
    return rows;
  }

  setFrame(id: string, etag: string): void {
    this.db.update(schema.messages).set({ frameEtag: etag }).where(eq(schema.messages.id, id)).run();
  }

  markShownByEtag(etag: string): void {
    this.db
      .update(schema.messages)
      .set({ shownAt: this.now().toISOString() })
      .where(and(eq(schema.messages.frameEtag, etag), isNull(schema.messages.shownAt)))
      .run();
  }
}
