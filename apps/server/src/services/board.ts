import { and, asc, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { BOARD_MAX_ACTIVE } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { Clock } from './display.js';

/**
 * Board: several people add notes, it empties only when marked as done.
 * Above 6 active notes the oldest are marked as done automatically (the e-ink stops being
 * readable before it runs out of space).
 */

export type BoardRow = typeof schema.boardMessages.$inferSelect;

export interface BoardMessageDto {
  id: number;
  text: string;
  sender: string;
  title: string | null;
  created_at: string;
  shown_at: string | null;
  archived_at: string | null;
}

export const toDto = (r: BoardRow): BoardMessageDto => ({
  id: r.id,
  text: r.text,
  sender: r.sender,
  title: r.title,
  created_at: r.createdAt,
  shown_at: r.shownAt,
  archived_at: r.archivedAt,
});

export interface BoardHooks {
  /** the board content changed (re-render, wake the long-poll) */
  changed: () => void;
  /** notes marked as done (webhook eink.ack) */
  archived: (items: BoardRow[], by: string) => void;
}

export class BoardService {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    private readonly hooks: BoardHooks,
  ) {}

  active(): BoardRow[] {
    return this.db
      .select()
      .from(schema.boardMessages)
      .where(isNull(schema.boardMessages.archivedAt))
      .orderBy(asc(schema.boardMessages.id))
      .limit(BOARD_MAX_ACTIVE)
      .all();
  }

  get(id: number): BoardRow | null {
    return this.db.select().from(schema.boardMessages).where(eq(schema.boardMessages.id, id)).get() ?? null;
  }

  history(limit: number): BoardRow[] {
    return this.db.select().from(schema.boardMessages).orderBy(desc(schema.boardMessages.id)).limit(limit).all();
  }

  add(input: { text: string; sender: string; title?: string | null; source: string; sound?: string | null }): BoardRow {
    const at = this.now().toISOString();
    const row = this.db
      .insert(schema.boardMessages)
      .values({ text: input.text, sender: input.sender.slice(0, 40), title: input.title ?? null, source: input.source, createdAt: at, sound: input.sound ?? null })
      .returning()
      .get();
    // keep the board readable: the oldest above the limit are marked as done (no webhook)
    const keep = this.db
      .select({ id: schema.boardMessages.id })
      .from(schema.boardMessages)
      .where(isNull(schema.boardMessages.archivedAt))
      .orderBy(desc(schema.boardMessages.id))
      .limit(BOARD_MAX_ACTIVE)
      .all()
      .map((r) => r.id);
    const overflow = this.db
      .select({ id: schema.boardMessages.id })
      .from(schema.boardMessages)
      .where(isNull(schema.boardMessages.archivedAt))
      .all()
      .map((r) => r.id)
      .filter((id) => !keep.includes(id));
    if (overflow.length) {
      this.db.update(schema.boardMessages).set({ archivedAt: at, archivedBy: 'limit' }).where(inArray(schema.boardMessages.id, overflow)).run();
    }
    this.hooks.changed();
    return row;
  }

  /**
   * New text of an active note (a new voice note transcript). null = it does not exist or is
   * already done. The note counts as unseen again (delivery state, sound).
   */
  updateText(id: number, text: string): BoardRow | null {
    const item = this.get(id);
    if (!item || item.archivedAt) return null;
    this.db.update(schema.boardMessages).set({ text, shownAt: null }).where(eq(schema.boardMessages.id, id)).run();
    this.hooks.changed();
    return this.get(id);
  }

  private archive(ids: number[], by: string): BoardRow[] {
    if (!ids.length) return [];
    const at = this.now().toISOString();
    const before = this.db.select().from(schema.boardMessages).where(inArray(schema.boardMessages.id, ids)).all();
    this.db
      .update(schema.boardMessages)
      .set({ archivedAt: at, archivedBy: by })
      .where(and(inArray(schema.boardMessages.id, ids), isNull(schema.boardMessages.archivedAt)))
      .run();
    const done = before.filter((r) => !r.archivedAt).map((r) => ({ ...r, archivedAt: at, archivedBy: by }));
    if (done.length) {
      this.hooks.changed();
      this.hooks.archived(done, by);
    }
    return done;
  }

  /** null = it does not exist or is already done (nothing changes). */
  archiveOne(id: number, by: string): BoardRow | null {
    const item = this.get(id);
    if (!item || item.archivedAt) return null;
    return this.archive([id], by)[0] ?? null;
  }

  /**
   * Keeps only `id`, marks the others as done. null = the target does not exist → nothing changes (checked
   * before the update on purpose: a typo in the id must not clear the whole board).
   */
  keepOnly(id: number, by: string): BoardRow[] | null {
    const target = this.get(id);
    if (!target || target.archivedAt) return null;
    const others = this.db
      .select({ id: schema.boardMessages.id })
      .from(schema.boardMessages)
      .where(and(isNull(schema.boardMessages.archivedAt), ne(schema.boardMessages.id, id)))
      .all()
      .map((r) => r.id);
    return this.archive(others, by);
  }

  clear(by: string): BoardRow[] {
    return this.archive(
      this.active().map((r) => r.id),
      by,
    );
  }

  /** The display drew the board frame: mark the notes as shown. */
  markShown(): void {
    const at = this.now().toISOString();
    this.db
      .update(schema.boardMessages)
      .set({ shownAt: at })
      .where(and(isNull(schema.boardMessages.archivedAt), isNull(schema.boardMessages.shownAt)))
      .run();
  }
}
