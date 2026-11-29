import { formatPattern } from './datetime.js';
import { weatherIcon, weatherText, windDirText } from './weather.js';

/**
 * Data bindings: `{{ weather.temperature | round(0) }} °C` in text and the condition
 * `visibleIf` (e.g. `weather.temperature < 0 && !event.active`). A small custom parser, no
 * `eval` – users write the expressions and they are evaluated on the server.
 */

export type Vars = Record<string, unknown>;

const MAX_LEN = 500;

/** Value at the path `a.b.0.c` or `a.b[0].c`; unknown = undefined. */
export function getPath(vars: unknown, path: string): unknown {
  let cur: unknown = vars;
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== 'object') return undefined;
    // own properties only (no __proto__, constructor…)
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const NUM = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });

function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

export function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : NUM.format(v);
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map(stringify).join(', ');
  if (typeof v === 'object') return '';
  return String(v);
}

/** Filters: round, fixed, number, date, upper, lower, default, truncate, pad, weather_icon, weather_text, wind_dir. */
function applyFilter(v: unknown, name: string, args: unknown[], timeZone: string): unknown {
  switch (name) {
    case 'round': {
      const n = toNumber(v);
      if (n === null) return v;
      const d = Math.max(0, Math.min(6, Number(args[0] ?? 0)));
      const f = 10 ** d;
      return Math.round(n * f) / f;
    }
    case 'fixed': {
      const n = toNumber(v);
      if (n === null) return v;
      return n.toLocaleString('en-GB', { minimumFractionDigits: Number(args[0] ?? 1), maximumFractionDigits: Number(args[0] ?? 1) });
    }
    case 'number': {
      const n = toNumber(v);
      return n === null ? v : n.toLocaleString('en-GB');
    }
    case 'date': {
      const d = v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : null;
      if (!d || Number.isNaN(d.getTime())) return v;
      return formatPattern(d, String(args[0] ?? 'd MMM yyyy'), timeZone);
    }
    case 'upper':
      return stringify(v).toLocaleUpperCase('en-GB');
    case 'lower':
      return stringify(v).toLocaleLowerCase('en-GB');
    case 'default':
      return v === null || v === undefined || v === '' ? args[0] : v;
    case 'truncate': {
      const s = stringify(v);
      const n = Math.max(1, Number(args[0] ?? 30));
      return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
    }
    case 'pad': {
      const s = stringify(v);
      return s.padStart(Math.max(0, Math.min(40, Number(args[0] ?? 2))), String(args[1] ?? '0'));
    }
    // WMO weather code → Meteocons icon name (`| weather_icon(weather.is_day)` = night icon)
    case 'weather_icon': {
      const n = toNumber(v);
      if (n === null) return 'not-available';
      const day = args[0] === undefined || args[0] === null ? true : args[0] !== false && args[0] !== 'false' && args[0] !== 0;
      return weatherIcon(n, day);
    }
    case 'weather_text': {
      const n = toNumber(v);
      return n === null ? '' : weatherText(n);
    }
    case 'wind_dir':
      return windDirText(toNumber(v));
    default:
      return v;
  }
}

// ── expression tokenizer and parser ──────────────────────────────────────────
type Tok = { t: 'num'; v: number } | { t: 'str'; v: string } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      out.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('<>!()|,'.includes(c)) {
      out.push({ t: 'op', v: c });
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new Error('unterminated string');
      out.push({ t: 'str', v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i));
    if (num && (c !== '-' || out.length === 0 || out[out.length - 1]!.t === 'op')) {
      out.push({ t: 'num', v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = /^[\p{L}_][\p{L}\p{N}_.[\]]*/u.exec(src.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0] });
      i += id[0].length;
      continue;
    }
    throw new Error(`unknown character "${c}"`);
  }
  return out;
}

/**
 * Grammar: or → and ('||' and)* ; and → not ('&&' not)* ; not → '!' not | cmp ;
 * cmp → pipe (op pipe)? ; pipe → atom ('|' filter ('(' args ')')?)* ; atom → num | str | path | '(' or ')'
 */
function evaluate(src: string, vars: Vars, timeZone: string): unknown {
  if (src.length > MAX_LEN) throw new Error('expression is too long');
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos];
  const eat = (v?: string) => {
    const t = toks[pos];
    if (!t || (v !== undefined && !(t.t === 'op' && t.v === v))) throw new Error(`expected "${v ?? 'expression'}"`);
    pos++;
    return t;
  };
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;

  const atom = (): unknown => {
    const t = peek();
    if (!t) throw new Error('missing expression');
    if (isOp('(')) {
      eat('(');
      const v = or();
      eat(')');
      return v;
    }
    pos++;
    if (t.t === 'num' || t.t === 'str') return t.v;
    if (t.t === 'id') {
      if (t.v === 'true') return true;
      if (t.v === 'false') return false;
      if (t.v === 'null') return null;
      return getPath(vars, t.v);
    }
    throw new Error(`unexpected "${t.v}"`);
  };
  const pipe = (): unknown => {
    let v = atom();
    while (isOp('|')) {
      eat('|');
      const name = eat();
      if (name.t !== 'id') throw new Error('expected a filter name');
      const args: unknown[] = [];
      if (isOp('(')) {
        eat('(');
        while (!isOp(')')) {
          const a = eat();
          args.push(a.t === 'num' || a.t === 'str' ? a.v : a.t === 'id' ? getPath(vars, a.v) : undefined);
          if (isOp(',')) eat(',');
        }
        eat(')');
      }
      v = applyFilter(v, name.v, args, timeZone);
    }
    return v;
  };
  const cmp = (): unknown => {
    const a = pipe();
    const t = peek();
    if (t?.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      pos++;
      const b = pipe();
      const na = toNumber(a), nb = toNumber(b);
      const [x, y] = na !== null && nb !== null ? [na, nb] : [stringify(a), stringify(b)];
      switch (t.v) {
        case '==':
          return x === y;
        case '!=':
          return x !== y;
        case '<':
          return x < y;
        case '<=':
          return x <= y;
        case '>':
          return x > y;
        default:
          return x >= y;
      }
    }
    return a;
  };
  const not = (): unknown => {
    if (isOp('!')) {
      eat('!');
      return !truthy(not());
    }
    return cmp();
  };
  const and = (): unknown => {
    let v = not();
    while (isOp('&&')) {
      eat('&&');
      const r = not();
      v = truthy(v) && truthy(r);
    }
    return v;
  };
  const or = (): unknown => {
    let v = and();
    while (isOp('||')) {
      eat('||');
      const r = and();
      v = truthy(v) || truthy(r);
    }
    return v;
  };
  const v = or();
  if (pos < toks.length) throw new Error(`unexpected "${(toks[pos] as { v: unknown }).v}"`);
  return v;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return !!v && v !== '0';
}

/** Replaces `{{ … }}` in text. A broken expression is shown as "⚠" so it is obvious on the display. */
export function resolveTemplate(text: string, vars: Vars, timeZone = 'Europe/Berlin'): string {
  if (!text.includes('{{')) return text;
  return text.replace(/\{\{([\s\S]*?)\}\}/g, (_, expr: string) => {
    try {
      return stringify(evaluate(expr.trim(), vars, timeZone));
    } catch {
      return '⚠';
    }
  });
}

/** Value of an expression (without `{{ }}`), e.g. for a chart and a table; a broken expression = undefined. */
export function evalExpression(expr: string, vars: Vars, timeZone = 'Europe/Berlin'): unknown {
  const e = expr.trim().replace(/^\{\{([\s\S]*)\}\}$/, '$1').trim();
  if (!e) return undefined;
  try {
    return evaluate(e, vars, timeZone);
  } catch {
    return undefined;
  }
}

/** Visibility condition; empty = visible, broken = visible (better to show than to hide). */
export function evalCondition(expr: string | null | undefined, vars: Vars, timeZone = 'Europe/Berlin'): boolean {
  if (!expr || !expr.trim()) return true;
  try {
    return truthy(evaluate(expr.trim(), vars, timeZone));
  } catch {
    return true;
  }
}

/** Expression check for the editor: null = OK, otherwise an error message. */
export function checkExpression(expr: string): string | null {
  try {
    evaluate(expr, {}, 'Europe/Berlin');
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

export function hasBindings(text: string): boolean {
  return text.includes('{{');
}
