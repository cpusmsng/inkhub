import qrcode from 'qrcode-generator';

/**
 * Encoding of barcodes (Code 128, EAN-13) and QR codes into modules. Plain JS without DOM, runs
 * on the server and in the browser. Drawing (whole px per module) is done by `components.ts`.
 */

// ── Code 128 ─────────────────────────────────────────────────────────────────
/** Bar and space widths for values 0–106 (103–105 = Start A/B/C, 106 = Stop). */
export const CODE128_WIDTHS: readonly string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

const START_B = 104;
const START_C = 105;
const STOP = 106;

function widthsToBits(widths: string): string {
  let out = '';
  for (let i = 0; i < widths.length; i++) out += (i % 2 === 0 ? '1' : '0').repeat(Number(widths[i]));
  return out;
}

export interface EncodedBarcode {
  /** modules left to right, 1 = bar (without the quiet zone) */
  bits: string;
  /** quiet zone on the left and right in modules */
  quiet: [number, number];
  /** text under the code */
  text: string;
  /** EAN-13: modules of the guard bars that go lower (indexes into `bits`) */
  guards?: Set<number>;
}

/** Code 128 symbol values including the start and the checksum (without the stop). */
export function code128Values(content: string): number[] | null {
  if (!content) return null;
  let values: number[];
  if (/^\d+$/.test(content) && content.length % 2 === 0) {
    values = [START_C];
    for (let i = 0; i < content.length; i += 2) values.push(Number(content.slice(i, i + 2)));
  } else {
    values = [START_B];
    for (const ch of content) {
      const c = ch.charCodeAt(0);
      if (ch.length !== 1 || c < 32 || c > 127) return null;
      values.push(c - 32);
    }
  }
  let sum = values[0]!;
  for (let i = 1; i < values.length; i++) sum += values[i]! * i;
  values.push(sum % 103);
  return values;
}

/** Code 128: digit pairs as set C (shorter code), otherwise set B (ASCII 32–127). */
export function encodeCode128(input: string): EncodedBarcode | null {
  // diacritics are stripped (Code 128 B has ASCII only)
  const content = input.normalize('NFD').replace(/[̀-ͯ]/g, '');
  const values = code128Values(content);
  if (!values) return null;
  const bits = [...values, STOP].map((v) => widthsToBits(CODE128_WIDTHS[v]!)).join('');
  return { bits, quiet: [10, 10], text: content };
}

// ── EAN-13 ───────────────────────────────────────────────────────────────────
const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_R = EAN_L.map((c) => [...c].map((b) => (b === '1' ? '0' : '1')).join(''));
const EAN_G = EAN_R.map((c) => [...c].reverse().join(''));
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLG', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

/** EAN-13 check digit from the first 12 digits. */
export function eanCheckDigit(digits12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/** EAN-13 from 12 digits (the check digit is computed) or 13 digits (the check digit is verified). */
export function encodeEan13(input: string): EncodedBarcode | null {
  const d = input.replace(/\s+/g, '');
  if (!/^\d{12,13}$/.test(d)) return null;
  const check = eanCheckDigit(d.slice(0, 12));
  if (d.length === 13 && Number(d[12]) !== check) return null;
  const full = d.slice(0, 12) + String(check);
  const parity = EAN_PARITY[Number(full[0])]!;
  let bits = '101';
  const guards = new Set<number>([0, 1, 2]);
  for (let i = 1; i <= 6; i++) bits += (parity[i - 1] === 'L' ? EAN_L : EAN_G)[Number(full[i])]!;
  for (let i = 0; i < 5; i++) guards.add(bits.length + i);
  bits += '01010';
  for (let i = 7; i <= 12; i++) bits += EAN_R[Number(full[i])]!;
  for (let i = 0; i < 3; i++) guards.add(bits.length + i);
  bits += '101';
  return { bits, quiet: [11, 7], text: full, guards };
}

export function encodeBarcode(format: 'code128' | 'ean13', content: string): EncodedBarcode | null {
  return format === 'ean13' ? encodeEan13(content) : encodeCode128(content);
}

// ── QR ───────────────────────────────────────────────────────────────────────
export interface QrMatrix {
  size: number;
  dark: (row: number, col: number) => boolean;
}

/** QR matrix (automatic version, byte mode in UTF-8); content that is too long = null. */
export function qrMatrix(content: string, ecLevel: 'L' | 'M' | 'Q' | 'H'): QrMatrix | null {
  if (!content) return null;
  // the library takes the lower 8 bits of each character of the string: UTF-8 bytes as characters 0–255
  let bytes = '';
  for (const b of new TextEncoder().encode(content)) bytes += String.fromCharCode(b);
  try {
    const q = qrcode(0, ecLevel);
    q.addData(bytes, 'Byte');
    q.make();
    return { size: q.getModuleCount(), dark: (r, c) => q.isDark(r, c) };
  } catch {
    return null;
  }
}
