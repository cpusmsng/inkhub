import { eq } from 'drizzle-orm';
import { schema, type Db } from '../db/index.js';
import type { Clock } from './display.js';

/** Small key-value store over the `kv` table (steps, Push data, settings). */
export class KvStore {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  get(key: string): { value: string; updatedAt: string } | null {
    const row = this.db.select().from(schema.kv).where(eq(schema.kv.key, key)).get();
    return row ? { value: row.value, updatedAt: row.updatedAt } : null;
  }

  set(key: string, value: string): string {
    const at = this.now().toISOString();
    this.db
      .insert(schema.kv)
      .values({ key, value, updatedAt: at })
      .onConflictDoUpdate({ target: schema.kv.key, set: { value, updatedAt: at } })
      .run();
    return at;
  }

  delete(key: string): void {
    this.db.delete(schema.kv).where(eq(schema.kv.key, key)).run();
  }
}
