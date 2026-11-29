import { createHash } from 'node:crypto';
import type { WarningItem, WarningLevel, WarningsData } from '@inkhub/render-core';
import type { FetchFn } from '../fetch-fn.js';

/**
 * Weather warnings from MeteoAlarm (EUMETNET).
 *
 * Source: the JSON feed `feeds-<country>` (default `slovakia`) – all valid CAP 1.2 warnings of a
 * country in one response, each with `info` in the national language and usually in English.
 * The legacy Atom feed (`/feeds/meteoalarm-legacy-atom-<country>`) has only `cap:event` and no
 * description (the text would have to be fetched from each warning's CAP detail), so we do not use it.
 * License: "terms equivalent to CC BY 4.0" (the feed's `<rights>` field) → the widget credits the source.
 *
 * Warnings are issued per region (EMMA_ID geocode, e.g. SK402 = Levice), each region is a
 * separate CAP message. The same event with the same time in different regions is merged here
 * into one item with a list of regions (otherwise "the whole country" would show the same icing 15×).
 *
 * Rendering is synchronous: `data()` reads the cache and `ensure()` fetches in the background (like weather.ts).
 */

export const WARNINGS_TTL_MS = 10 * 60_000;
/** '' = warnings off (MeteoAlarm covers Europe only); the admin picks a country in the web */
export const DEFAULT_WARNINGS_COUNTRY = '';
export const meteoAlarmUrl = (country: string) => `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${encodeURIComponent(country)}`;
export const METEOALARM_SK_URL = meteoAlarmUrl('slovakia');
const TIMEOUT_MS = 15_000;
const USER_AGENT = 'inkhub-server (https://github.com/cpusmsng/inkhub)';

export interface WarningRegion {
  code: string;
  name: string;
}

/**
 * Slovak districts for the picker in the widget. Code = MeteoAlarm EMMA_ID = "SK" + the district
 * code from the Slovak statistics office (region 1–8, alphabetical order). Verified on the feed of
 * 8 Nov 2026 for the Banská Bystrica region (SK601–613), Dolný Kubín SK503, Liptovský Mikuláš SK505,
 * Námestovo SK507, Ružomberok SK508, Tvrdošín SK510, Levice SK402 and Poprad SK706. Exception:
 * Rožňava came as SK124 (not SK808). The MeteoAlarm metadata API (list of geocodes) needs a token,
 * so the list is static and codes that arrive in the feed fix/extend it (`regions()`); the widget
 * also compares the region name. Other countries have no static list: only regions from the feed.
 */
export const SK_REGIONS: readonly WarningRegion[] = [
  // Bratislava Region
  ['SK101', 'Bratislava I'], ['SK102', 'Bratislava II'], ['SK103', 'Bratislava III'], ['SK104', 'Bratislava IV'], ['SK105', 'Bratislava V'],
  ['SK106', 'Malacky'], ['SK107', 'Pezinok'], ['SK108', 'Senec'],
  // Trnava Region
  ['SK201', 'Dunajská Streda'], ['SK202', 'Galanta'], ['SK203', 'Hlohovec'], ['SK204', 'Piešťany'], ['SK205', 'Senica'], ['SK206', 'Skalica'], ['SK207', 'Trnava'],
  // Trenčín Region
  ['SK301', 'Bánovce nad Bebravou'], ['SK302', 'Ilava'], ['SK303', 'Myjava'], ['SK304', 'Nové Mesto nad Váhom'], ['SK305', 'Partizánske'],
  ['SK306', 'Považská Bystrica'], ['SK307', 'Prievidza'], ['SK308', 'Púchov'], ['SK309', 'Trenčín'],
  // Nitra Region
  ['SK401', 'Komárno'], ['SK402', 'Levice'], ['SK403', 'Nitra'], ['SK404', 'Nové Zámky'], ['SK405', 'Šaľa'], ['SK406', 'Topoľčany'], ['SK407', 'Zlaté Moravce'],
  // Žilina Region
  ['SK501', 'Bytča'], ['SK502', 'Čadca'], ['SK503', 'Dolný Kubín'], ['SK504', 'Kysucké Nové Mesto'], ['SK505', 'Liptovský Mikuláš'], ['SK506', 'Martin'],
  ['SK507', 'Námestovo'], ['SK508', 'Ružomberok'], ['SK509', 'Turčianske Teplice'], ['SK510', 'Tvrdošín'], ['SK511', 'Žilina'],
  // Banská Bystrica Region
  ['SK601', 'Banská Bystrica'], ['SK602', 'Banská Štiavnica'], ['SK603', 'Brezno'], ['SK604', 'Detva'], ['SK605', 'Krupina'], ['SK606', 'Lučenec'],
  ['SK607', 'Poltár'], ['SK608', 'Revúca'], ['SK609', 'Rimavská Sobota'], ['SK610', 'Veľký Krtíš'], ['SK611', 'Zvolen'], ['SK612', 'Žarnovica'], ['SK613', 'Žiar nad Hronom'],
  // Prešov Region
  ['SK701', 'Bardejov'], ['SK702', 'Humenné'], ['SK703', 'Kežmarok'], ['SK704', 'Levoča'], ['SK705', 'Medzilaborce'], ['SK706', 'Poprad'], ['SK707', 'Prešov'],
  ['SK708', 'Sabinov'], ['SK709', 'Snina'], ['SK710', 'Stará Ľubovňa'], ['SK711', 'Stropkov'], ['SK712', 'Svidník'], ['SK713', 'Vranov nad Topľou'],
  // Košice Region
  ['SK801', 'Gelnica'], ['SK802', 'Košice I'], ['SK803', 'Košice II'], ['SK804', 'Košice III'], ['SK805', 'Košice IV'], ['SK806', 'Košice - okolie'],
  ['SK807', 'Michalovce'], ['SK124', 'Rožňava'], ['SK809', 'Sobrance'], ['SK810', 'Spišská Nová Ves'], ['SK811', 'Trebišov'],
].map(([code, name]) => ({ code: code!, name: name! }));

/** static region lists by MeteoAlarm country feed */
const STATIC_REGIONS: Record<string, readonly WarningRegion[]> = { slovakia: SK_REGIONS };

// ── parser ───────────────────────────────────────────────────────────────────
interface CapParam {
  valueName?: string;
  value?: string;
}
interface CapArea {
  areaDesc?: string;
  geocode?: CapParam[];
}
interface CapInfo {
  language?: string;
  event?: string;
  headline?: string;
  description?: string;
  severity?: string;
  onset?: string;
  effective?: string;
  expires?: string;
  parameter?: CapParam[];
  area?: CapArea[];
}
interface CapAlert {
  identifier?: string;
  sender?: string;
  sent?: string;
  status?: string;
  msgType?: string;
  references?: string;
  info?: CapInfo[];
}
export interface MeteoAlarmFeed {
  warnings?: { uuid?: string; alert?: CapAlert }[];
}

const LEVEL_RANK: Record<WarningLevel, number> = { yellow: 1, orange: 2, red: 3 };

/** awareness_level "2; yellow; Moderate" → yellow; without it by CAP severity. Green = no warning. */
export function levelOf(info: CapInfo): WarningLevel | null {
  const al = info.parameter?.find((p) => p.valueName === 'awareness_level')?.value?.toLowerCase() ?? '';
  for (const l of ['red', 'orange', 'yellow'] as const) if (al.includes(l)) return l;
  if (al.includes('green')) return null;
  switch ((info.severity ?? '').toLowerCase()) {
    case 'extreme':
      return 'red';
    case 'severe':
      return 'orange';
    case 'moderate':
      return 'yellow';
    default:
      return null;
  }
}

/** MeteoAlarm event types (awareness_type "1; Wind") – fallback when the text does not match. */
const AWARENESS_TYPE: Record<number, string> = {
  1: 'Wind',
  2: 'Snow and ice',
  3: 'Thunderstorms',
  4: 'Fog',
  5: 'High temperatures',
  6: 'Low temperatures',
  7: 'Coastal event',
  8: 'Forest fires',
  9: 'Avalanches',
  10: 'Rain',
  12: 'Flooding',
  13: 'Rain and flooding',
};

/**
 * Short event name. Works on English text and on Slovak text ("Výstraha pred poľadovicou",
 * matched by word stems); other languages fall back to awareness_type. The order matters.
 */
const EVENT_RULES: [RegExp, string][] = [
  [/vetr\S* na horách|wind on mountains/, 'Wind on mountains'],
  [/snehov\S* jazyk|snow ?drift|blowing snow/, 'Snowdrifts'],
  [/poľadovic|icing|black ice|glaze/, 'Icing'],
  [/námraz|rime/, 'Rime'],
  [/krupobit|hail/, 'Hail'],
  [/búrk|thunder/, 'Thunderstorms'],
  [/prívalov|flash flood/, 'Flash flood'],
  [/povod|flood/, 'Flooding'],
  [/lavín|avalanche/, 'Avalanches'],
  [/snežen|sneh|snow/, 'Snow'],
  [/víchric|vetr|vietor|wind/, 'Wind'],
  [/hml|fog/, 'Fog'],
  [/mráz|mraz|frost/, 'Frost'],
  [/vysok\S* tepl|horúč|high.temp|heat/, 'High temperatures'],
  [/nízk\S* tepl|low.temp|cold/, 'Low temperatures'],
  [/požiar|fire/, 'Fires'],
  [/dažď|dážď|zrážk|rain/, 'Rain'],
];

export function eventName(event: string, awarenessType?: string): string {
  const e = event.toLowerCase();
  for (const [re, name] of EVENT_RULES) if (re.test(e)) return name;
  const n = Number.parseInt(awarenessType ?? '', 10);
  return AWARENESS_TYPE[n] ?? (event.trim() || 'Warning');
}
/** @deprecated use `eventName` */
export const eventNameSk = eventName;

/** Hard line breaks in the feed: joins the lines of a paragraph with a space, separates paragraphs with one `\n`. */
function cleanText(s: string | undefined): string {
  return (s ?? '')
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

const iso = (s: string | undefined): string | null => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** `info` in the preferred language, otherwise English, otherwise the first one. */
function pickInfo(infos: CapInfo[], language: string): CapInfo | undefined {
  const lang = (l: string) => infos.find((i) => i.language?.toLowerCase().startsWith(l));
  return lang(language.toLowerCase()) ?? lang('en') ?? infos[0];
}

/** Message identifiers referenced by `references` ("sender,identifier,sent …"). */
function referencedIds(refs: string | undefined): string[] {
  return (refs ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((r) => r.split(',')[1] ?? '')
    .filter(Boolean);
}

/**
 * MeteoAlarm JSON feed → merged active warnings. Drops: status ≠ Actual, cancelled
 * (`msgType=Cancel`) and messages replaced by a newer one (Update/Cancel via `references`),
 * expired, green level. Order: level descending, then onset. `language` = preferred `info` language.
 */
export function parseMeteoAlarm(feed: MeteoAlarmFeed, now: Date, language = 'en'): WarningItem[] {
  const alerts = (feed.warnings ?? []).map((w) => w.alert).filter((a): a is CapAlert => !!a);
  const superseded = new Set(alerts.flatMap((a) => referencedIds(a.references)));
  const nowMs = now.getTime();

  interface Group {
    item: WarningItem;
    descs: { region: string; text: string }[];
  }
  const groups = new Map<string, Group>();
  for (const a of alerts) {
    if ((a.status ?? 'Actual') !== 'Actual') continue;
    const msgType = (a.msgType ?? 'Alert').toLowerCase();
    if (msgType === 'cancel' || msgType === 'ack' || msgType === 'error') continue;
    if (a.identifier && superseded.has(a.identifier)) continue;
    const info = pickInfo(a.info ?? [], language);
    if (!info) continue;
    const level = levelOf(info);
    if (!level) continue;
    const expires = iso(info.expires);
    if (expires && Date.parse(expires) <= nowMs) continue;
    const onset = iso(info.onset) ?? iso(info.effective);
    const awarenessType = info.parameter?.find((p) => p.valueName === 'awareness_type')?.value;
    const event = eventName(info.event ?? '', awarenessType);
    const headline = cleanText(info.headline);
    const regions = (info.area ?? []).map((ar) => ({
      code: ar.geocode?.find((g) => g.valueName === 'EMMA_ID')?.value ?? ar.geocode?.[0]?.value ?? '',
      name: (ar.areaDesc ?? '').trim(),
    }));
    const key = [level, event, info.event ?? '', headline, onset ?? '', expires ?? ''].join('|');
    let g = groups.get(key);
    if (!g) {
      g = {
        item: { id: createHash('sha1').update(key).digest('hex').slice(0, 12), level, event, headline, description: '', onset, expires, regions: [] },
        descs: [],
      };
      groups.set(key, g);
    }
    for (const r of regions) if (!g.item.regions.some((x) => x.code === r.code && x.name === r.name)) g.item.regions.push(r);
    g.descs.push({ region: regions[0]?.name ?? '', text: cleanText(info.description) });
  }

  const items: WarningItem[] = [];
  for (const g of groups.values()) {
    const first = g.descs[0]?.text ?? '';
    if (g.item.regions.length <= 1) g.item.description = first;
    else {
      // descriptions differ only by the region name ("In the Levice district …") → a general sentence
      const region = g.descs[0]!.region;
      g.item.description = region ? generalize(first, escapeRe(region)) : first;
    }
    g.item.regions.sort((x, y) => x.name.localeCompare(y.name, 'en'));
    items.push(g.item);
  }
  return items.sort((x, y) => LEVEL_RANK[y.level] - LEVEL_RANK[x.level] || (x.onset ?? '').localeCompare(y.onset ?? '') || x.event.localeCompare(y.event, 'en'));
}

/** one region's name in the description → "the affected districts" (English and Slovak wording) */
function generalize(text: string, region: string): string {
  return text
    .replace(new RegExp(`the ${region} district`, 'g'), 'the affected districts')
    .replace(new RegExp(`\\bdistrict ${region}`, 'g'), 'the affected districts')
    .replace(new RegExp(`V okrese ${region}`, 'g'), 'V dotknutých okresoch')
    .replace(new RegExp(`okrese ${region}`, 'g'), 'dotknutých okresoch');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── service ──────────────────────────────────────────────────────────────────
async function getJsonOnce(fetchFn: FetchFn, url: string): Promise<unknown> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { signal: controller.signal, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** GET JSON with one retry (the first connection after start sometimes times out). */
async function getJson(fetchFn: FetchFn, url: string): Promise<unknown> {
  try {
    return await getJsonOnce(fetchFn, url);
  } catch {
    await new Promise((r) => setTimeout(r, 500));
    return getJsonOnce(fetchFn, url);
  }
}

export interface WarningsOptions {
  /** MeteoAlarm country feed (`feeds-<country>`), e.g. `slovakia`, `germany`, `united-kingdom`; '' = off.
   *  A function = read on every use (web setting). */
  country?: string | (() => string);
  /** preferred CAP `info` language (ISO 639-1); falls back to English */
  language?: string;
  /** full feed URL (tests); overrides `country` */
  url?: string;
}

export class WarningsService {
  private cache: WarningsData | null = null;
  private inflight: Promise<void> | null = null;
  private failedAt = 0;
  /** regions that came in the feed (they fix the static list) */
  private seen = new Map<string, string>();
  /** country the cache belongs to (a changed setting drops the cache) */
  private cachedFor: string | null = null;
  onUpdate: () => void = () => {};

  constructor(
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => Date = () => new Date(),
    private readonly opts: WarningsOptions = {},
  ) {}

  get country(): string {
    const c = typeof this.opts.country === 'function' ? this.opts.country() : this.opts.country;
    return c ?? DEFAULT_WARNINGS_COUNTRY;
  }

  /** false = no country set (and no test URL): no download, no warnings */
  get enabled(): boolean {
    return !!this.opts.url || !!this.country;
  }

  /** Drops data of another country after the setting changed. */
  private syncCountry(): void {
    const c = this.opts.url ?? this.country;
    if (this.cachedFor === c) return;
    this.cachedFor = c;
    this.cache = null;
    this.seen.clear();
    this.failedAt = 0;
  }

  private get url(): string {
    return this.opts.url ?? meteoAlarmUrl(this.country);
  }

  /** Synchronously from the cache, without expired items. Before the first download `fetchedAt: null`. */
  data(): WarningsData {
    this.syncCountry();
    if (!this.enabled || !this.cache) return { items: [], fetchedAt: null };
    const nowMs = this.now().getTime();
    return { items: this.cache.items.filter((i) => !i.expires || Date.parse(i.expires) > nowMs), fetchedAt: this.cache.fetchedAt };
  }

  /** true when data is in the cache (even older than the TTL). */
  has(): boolean {
    this.syncCountry();
    // off = nothing to wait for (the widget shows no warnings instead of "loading")
    return !this.enabled || this.cache !== null;
}

  /**
   * Part of the frame cache key: changes after a new download, when a warning expires or starts
   * (text "from … to …" → "until …"). The day in the text ("tomorrow") is covered by the date part of the key in DisplayService.
   */
  cacheKey(): string {
    const nowMs = this.now().getTime();
    const d = this.data();
    return `${d.fetchedAt ?? '-'}:${d.items.map((i) => `${i.id}${i.onset && Date.parse(i.onset) > nowMs ? 'f' : 'a'}`).join(',')}`;
  }

  /** Fetches in the background if missing or older than the TTL. Errors do not block rendering. */
  ensure(): void {
    this.syncCountry();
    if (!this.enabled) return;
    const nowMs = this.now().getTime();
    if (this.cache?.fetchedAt && nowMs - Date.parse(this.cache.fetchedAt) < WARNINGS_TTL_MS) return;
    // after an error retry in 2 min at the earliest (do not flood the API)
    if (this.failedAt > nowMs - 120_000) return;
    if (this.inflight) return;
    this.inflight = this.refresh().finally(() => (this.inflight = null));
  }

  async refresh(): Promise<void> {
    this.syncCountry();
    if (!this.enabled) return;
    const forCountry = this.cachedFor;
    try {
      const feed = (await getJson(this.fetchFn, this.url)) as MeteoAlarmFeed;
      if (!feed || typeof feed !== 'object' || !Array.isArray(feed.warnings)) throw new Error('unexpected MeteoAlarm format');
      // the setting changed while downloading: throw the result away
      if (forCountry !== (this.opts.url ?? this.country)) return;
      const now = this.now();
      const items = parseMeteoAlarm(feed, now, this.opts.language ?? 'en');
      for (const it of items) for (const r of it.regions) if (r.code && r.name) this.seen.set(r.code, r.name);
      this.cache = { items, fetchedAt: now.toISOString() };
      this.failedAt = 0;
      this.onUpdate();
    } catch {
      this.failedAt = this.now().getTime();
    }
  }

  /** Regions for the picker in the widget (static list + codes from the feed), alphabetically. */
  regions(): WarningRegion[] {
    this.syncCountry();
    if (!this.enabled) return [];
    const byCode = new Map<string, string>((STATIC_REGIONS[this.country] ?? []).map((r) => [r.code, r.name]));
    for (const [code, name] of this.seen) {
      // the same region under another code (e.g. Rožňava): the feed's code wins
      for (const [c, n] of byCode) if (n === name && c !== code) byCode.delete(c);
      byCode.set(code, name);
    }
    return [...byCode].map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }
}
