import variantModule from '@jitl/quickjs-wasmfile-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';

// the package types are CJS (default = the whole module), at runtime in ESM default is the variant itself
const variant = ((variantModule as unknown as { default?: QuickJSSyncVariant }).default ?? variantModule) as unknown as QuickJSSyncVariant;

/**
 * Script sandbox: QuickJS compiled to WASM, with no access to the network,
 * files or the process. Every run has its own runtime with a memory (32 MB) and time
 * (500 ms) limit. Inputs go in as JSON and the result comes out as JSON – no shared objects.
 * `console.log` is captured (max. 50 lines).
 */

export const SCRIPT_MEMORY_BYTES = 32 * 1024 * 1024;
export const SCRIPT_TIME_MS = 500;
/** script result after serializing to JSON */
export const SCRIPT_RESULT_MAX = 512 * 1024;
const MAX_LOG_LINES = 50;
const MAX_LOG_LINE = 500;

export interface ScriptRun {
  ok: boolean;
  /** function result (JSON value); null on error */
  result: unknown;
  logs: string[];
  /** readable error, with the line number if QuickJS knows it */
  error: string | null;
  ms: number;
}

export interface RunOptions {
  /** file name in error messages (`transform.js:3`) */
  filename?: string;
  timeMs?: number;
  memoryBytes?: number;
}

function stringifyLog(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** QuickJS error → text with the line number (from the stack trace `at transform (transform.js:3)`). */
function describeError(e: unknown, filename: string, timedOut: boolean): string {
  if (timedOut) return `The script exceeded the time limit of ${SCRIPT_TIME_MS} ms (infinite loop?)`;
  if (e && typeof e === 'object') {
    const o = e as { name?: string; message?: string; stack?: string };
    const msg = `${o.name ?? 'Error'}: ${o.message ?? ''}`.trim();
    if (/out of memory/i.test(o.message ?? '')) return `The script exceeded the memory limit of ${SCRIPT_MEMORY_BYTES / 1024 / 1024} MB`;
    const line = o.stack?.match(new RegExp(`${filename.replace('.', '\\.')}:(\\d+)`));
    return line ? `${msg} (line ${line[1]})` : msg;
  }
  return String(e);
}

export class Sandbox {
  private constructor(private readonly qjs: QuickJSWASMModule) {}

  private static shared: Promise<Sandbox> | null = null;

  /** Loads the WASM module (once per process; every call still has its own runtime). */
  static load(): Promise<Sandbox> {
    Sandbox.shared ??= newQuickJSWASMModuleFromVariant(variant).then((m) => new Sandbox(m));
    return Sandbox.shared;
  }

  /**
   * Calls the function `fn` defined in `code` with the arguments `args` (JSON values).
   * Example: `call('function transform(r, ctx) { return r.body }', 'transform', [response, ctx])`.
   */
  call(code: string, fn: string, args: unknown[], opts: RunOptions = {}): ScriptRun {
    const started = Date.now();
    const filename = opts.filename ?? 'script.js';
    const logs: string[] = [];
    const deadline = started + (opts.timeMs ?? SCRIPT_TIME_MS);
    const runtime = this.qjs.newRuntime();
    runtime.setMemoryLimit(opts.memoryBytes ?? SCRIPT_MEMORY_BYTES);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
    const vm = runtime.newContext();
    const done = (r: Omit<ScriptRun, 'logs' | 'ms'>): ScriptRun => ({ ...r, logs, ms: Date.now() - started });
    try {
      this.installConsole(vm, logs);
      let argsJson: string;
      try {
        argsJson = JSON.stringify(args);
      } catch {
        return done({ ok: false, result: null, error: 'The script input cannot be serialized' });
      }
      const input = vm.newString(argsJson);
      vm.setProp(vm.global, '__eink_args', input);
      input.dispose();

      const def = vm.evalCode(code, filename);
      if (def.error) return done({ ok: false, result: null, error: this.errorOf(vm, def.error, filename, Date.now() >= deadline) });
      def.value.dispose();

      const call = vm.evalCode(
        `(() => { if (typeof ${fn} !== 'function') throw new TypeError('The script must define a function ${fn}(…)'); const r = ${fn}.apply(null, JSON.parse(__eink_args)); return r === undefined ? 'null' : JSON.stringify(r); })()`,
        'eink-call.js',
      );
      if (call.error) return done({ ok: false, result: null, error: this.errorOf(vm, call.error, filename, Date.now() >= deadline) });
      const json = vm.getString(call.value);
      call.value.dispose();
      if (json.length > SCRIPT_RESULT_MAX) return done({ ok: false, result: null, error: `The script result is larger than ${SCRIPT_RESULT_MAX / 1024} kB` });
      return done({ ok: true, result: JSON.parse(json) as unknown, error: null });
    } catch (err) {
      // host error (e.g. out of memory while transferring the result)
      return done({ ok: false, result: null, error: describeError(err, filename, Date.now() >= deadline) });
    } finally {
      vm.dispose();
      runtime.dispose();
    }
  }

  private errorOf(vm: QuickJSContext, handle: QuickJSHandle, filename: string, timedOut: boolean): string {
    let e: unknown;
    try {
      e = vm.dump(handle);
    } finally {
      handle.dispose();
    }
    const interrupted = typeof e === 'object' && e !== null && /interrupted/i.test(String((e as { message?: string }).message));
    return describeError(e, filename, timedOut || interrupted);
  }

  private installConsole(vm: QuickJSContext, logs: string[]): void {
    const consoleObj = vm.newObject();
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const f = vm.newFunction(level, (...args) => {
        if (logs.length >= MAX_LOG_LINES) return;
        const line = args.map((a) => stringifyLog(vm.dump(a))).join(' ');
        logs.push((level === 'log' || level === 'info' ? '' : `[${level}] `) + (line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…` : line));
        if (logs.length === MAX_LOG_LINES) logs.push('… more lines omitted');
      });
      vm.setProp(consoleObj, level, f);
      f.dispose();
    }
    vm.setProp(vm.global, 'console', consoleObj);
    consoleObj.dispose();
  }
}
