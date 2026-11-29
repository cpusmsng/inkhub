/**
 * Savings voice commands (transcript of a voice note from the green button):
 *
 *   "Savings, add 5 euros to Ben."           → deposit
 *   "Savings, take 3.50 from Anna."          → withdrawal
 *   "Savings, new balance Anna 42 euros."    → balance adjustment to the amount
 *   "Savings, Anna has 42 euros."            → balance adjustment
 *
 * The hotword (default "savings") must be among the first words. The kid's name is matched
 * case- and diacritics-insensitively, also as a possessive ("Anna's"). Amount in digits
 * ("5", "3.50", "3,50", "€5", "5€", "5 euros 50 cents", "50 cents") or in words up to 999
 * ("five", "twenty-five", "a hundred and five").
 */

export type SavingsVoiceCommand = { kind: 'add' | 'sub' | 'set'; kidId: string; kidName: string; cents: number };
export type SavingsVoiceResult = { ok: true; command: SavingsVoiceCommand } | { ok: false; error: string } | null;

/** lowercase without diacritics */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** transcript to words: decimal point/comma stays (3,50 → 3.50), "'s" and other punctuation go */
export function tokens(text: string): string[] {
  return fold(text)
    .replace(/(\p{L})['’]s(?!\p{L})/gu, '$1')
    .replace(/(\d),(\d{3})(?!\d)/g, '$1$2')
    .replace(/(\d)\s*[,.]\s*(\d)/g, '$1.$2')
    .replace(/(\d)(€|eur)/g, '$1 $2')
    .replace(/€(\d)/g, '€ $1')
    .replace(/[^\p{L}\p{N}.€\s]/gu, ' ')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const ADD = ['add', 'added', 'plus', 'give', 'gave', 'deposit', 'deposited', 'put', 'credit', 'got', 'earned', 'saved', 'received'];
const SUB = ['subtract', 'subtracted', 'minus', 'take', 'took', 'remove', 'removed', 'withdraw', 'withdrew', 'deduct', 'deducted', 'spent', 'spend'];
/** "set" and "new balance" always win; "has" and "balance" alone only without add/subtract words */
const SET = ['set', 'reset'];
const SET_WEAK = ['has', 'balance'];

const UNITS = new Map(
  ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'].map((w, i) => [w, i]),
);
const TENS = new Map([
  ['twenty', 20],
  ['thirty', 30],
  ['forty', 40],
  ['fourty', 40],
  ['fifty', 50],
  ['sixty', 60],
  ['seventy', 70],
  ['eighty', 80],
  ['ninety', 90],
]);

/**
 * Number in words from `ts[i]` ("five", "twenty five", "a hundred and five", "one hundred
 * twenty"): value and how many words it took; null = not a number.
 */
export function wordNumber(ts: string[], i: number): { value: number; len: number } | null {
  const at = (k: number) => ts[k] ?? '';
  let j = i;
  let n = 0;
  let any = false;
  const lead = at(j) === 'a' || at(j) === 'an' ? 1 : UNITS.get(at(j));
  if (at(j) === 'hundred') {
    n = 100;
    j++;
    any = true;
  } else if (lead !== undefined && lead > 0 && lead < 10 && at(j + 1) === 'hundred') {
    n = lead * 100;
    j += 2;
    any = true;
  }
  if (any && at(j) === 'and' && (TENS.has(at(j + 1)) || UNITS.has(at(j + 1)))) j++;
  const tens = TENS.get(at(j));
  const unit = UNITS.get(at(j));
  if (tens !== undefined) {
    n += tens;
    j++;
    any = true;
    const u = UNITS.get(at(j));
    if (u !== undefined && u > 0 && u < 10) {
      n += u;
      j++;
    }
  } else if (unit !== undefined && !(any && unit === 0)) {
    n += unit;
    j++;
    any = true;
  }
  return any ? { value: n, len: j - i } : null;
}

const isEuro = (w: string | undefined) => w === '€' || (!!w && /^eur/.test(w));
const isCent = (w: string | undefined) => !!w && /^cents?$/.test(w);

/**
 * Amount in cents from the words: "5", "3.50", "5 euros 20 cents", "five euros", "twenty five
 * euros", "a euro". Takes the first number; if "euros" and another number under 100 follow
 * ("5 euros 50", "5 euros and 50 cents"), adds the cents. null = no amount.
 */
export function parseAmount(ts: string[]): number | null {
  const num = (i: number): { value: number; len: number } | null => {
    const w = ts[i];
    if (w === undefined) return null;
    if (/^\d+(\.\d{1,2})?$/.test(w)) return { value: Number(w), len: 1 };
    if ((w === 'a' || w === 'an') && (isEuro(ts[i + 1]) || isCent(ts[i + 1]))) return { value: 1, len: 1 };
    return wordNumber(ts, i);
  };
  for (let i = 0; i < ts.length; i++) {
    const a = num(i);
    if (!a) continue;
    let j = i + a.len;
    // cents alone ("50 cents") without euros
    if (isCent(ts[j])) return Math.round(a.value);
    let cents = Math.round(a.value * 100);
    if (isEuro(ts[j])) {
      j++;
      if (ts[j] === 'and') j++;
      const c = num(j);
      if (c && Number.isInteger(c.value) && c.value < 100 && !isEuro(ts[j + c.len])) cents += c.value;
    }
    return cents;
  }
  return null;
}

/** kids whose name (all its words) appears in the words, also with a trailing "s" ("Annas") */
export function findKid<K extends { id: string; name: string }>(ts: string[], kids: K[]): K[] {
  return kids.filter((k) => {
    const name = tokens(k.name).filter((w) => /\p{L}/u.test(w));
    if (!name.length || name.join('').length < 2) return false;
    return ts.some((_, i) => name.every((w, j) => ts[i + j] === w || (j === name.length - 1 && ts[i + j] === `${w}s`)));
  });
}

/** Hotword among the first 3 words of the transcript; returns the words after it, otherwise null. */
export function afterHotword(text: string, hotword: string): string[] | null {
  const hw = tokens(hotword);
  const ts = tokens(text);
  if (!hw.length) return null;
  for (let i = 0; i <= Math.min(2, ts.length - hw.length); i++) {
    if (hw.every((w, j) => ts[i + j] === w || (w.length > 4 && ts[i + j]!.startsWith(w.slice(0, w.length - 1))))) return ts.slice(i + hw.length);
  }
  return null;
}

/**
 * Parses a command. null = the transcript does not start with the hotword (not a savings
 * command, it goes to the board); `{ ok: false }` = hotword yes, but the command is not
 * understood (error text for the board).
 */
export function parseSavingsCommand(text: string, hotword: string, kids: { id: string; name: string }[]): SavingsVoiceResult {
  const ts = afterHotword(text, hotword);
  if (!ts) return null;
  const has = (list: string[]) => ts.some((t) => list.includes(t));
  const strongSet = has(SET) || ts.some((t, i) => (t === 'new' && ts[i + 1] === 'balance') || (t === 'has' && ts[i + 1] === 'got'));
  const kind: SavingsVoiceCommand['kind'] | null = strongSet ? 'set' : has(SUB) ? 'sub' : has(ADD) ? 'add' : has(SET_WEAK) ? 'set' : null;
  const found = findKid(ts, kids);
  const cents = parseAmount(ts) ?? (kind === 'set' && has(['nothing']) ? 0 : null);
  if (!kind) return { ok: false, error: 'missing what to do (add, subtract or new balance)' };
  if (!found.length) return { ok: false, error: `unknown kid's name (in savings: ${kids.map((k) => k.name).join(', ') || 'nobody'})` };
  if (found.length > 1) return { ok: false, error: `not sure whether ${found.map((k) => k.name).join(' or ')}` };
  if (cents === null || (cents === 0 && kind !== 'set')) return { ok: false, error: 'missing amount (e.g. 5 euros)' };
  return { ok: true, command: { kind, kidId: found[0]!.id, kidName: found[0]!.name, cents } };
}
