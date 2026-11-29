import { createHash } from 'node:crypto';
import type { Page } from '@inkhub/protocol';
import type { Sandbox, ScriptRun } from './sandbox.js';

/**
 * Page script: `function prepare(data, ctx) { return { … } }` receives the
 * values of all page sources (the same the bindings see) and returns an object whose keys
 * are added to the data (`return { total: … }` → `{{ total }}`). Runs in the same sandbox as
 * the source transform scripts.
 *
 * The result is memoized by script and input without the current second, so the periodic
 * cache key computation (every 30 s for each device) does not run QuickJS again until the data changes.
 */
export class PageScriptRunner {
  private memo = new Map<string, ScriptRun>();

  constructor(
    private readonly sandbox: Sandbox,
    private readonly timeZone: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  apply(page: Page, vars: Record<string, unknown>): { vars: Record<string, unknown>; run: ScriptRun | null } {
    const code = page.script?.trim();
    if (!code) return { vars, run: null };
    const { now: _now, ...clock } = (vars.time ?? {}) as Record<string, unknown>;
    const key = createHash('sha1')
      .update(code)
      .update('\0')
      .update(JSON.stringify({ ...vars, time: clock }))
      .digest('hex');
    let run = this.memo.get(key);
    if (!run) {
      run = this.sandbox.call(code, 'prepare', [vars, { now: this.now().toISOString(), tz: this.timeZone, page: { id: page.id, name: page.name } }], { filename: 'prepare.js' });
      if (run.ok && (run.result === null || typeof run.result !== 'object' || Array.isArray(run.result)))
        run = { ...run, ok: false, error: 'prepare(data, ctx) must return an object, e.g. return { total: 42 }' };
      if (this.memo.size >= 200) this.memo.clear();
      this.memo.set(key, run);
    }
    if (!run.ok) return { vars, run };
    return { vars: { ...vars, ...(run.result as Record<string, unknown>) }, run };
  }
}
