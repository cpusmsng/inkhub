import { z } from 'zod';
import { PaletteColor } from './palette.js';

/**
 * Scene model. Versioned: `schemaVersion` is bumped on an incompatible
 * change and the server has migrations for older versions.
 */
export const SCENE_SCHEMA_VERSION = 1;

export const PatternKind = z.enum(['checker50', 'checker25', 'checker75', 'hatch', 'hatchBack', 'dots']);
export type PatternKind = z.infer<typeof PatternKind>;

/** Fill with a pattern of two palette colors, e.g. "gray" = black/white checker50. */
export const Pattern = z.object({
  kind: PatternKind,
  fg: PaletteColor,
  bg: PaletteColor,
});
export type Pattern = z.infer<typeof Pattern>;

export const Style = z.object({
  fill: PaletteColor.nullable().default(null),
  pattern: Pattern.nullable().default(null),
  stroke: PaletteColor.nullable().default(null),
  strokeWidth: z.number().min(0).max(100).default(0),
  radius: z.number().min(0).max(400).default(0),
  dash: z.array(z.number().positive()).max(8).nullable().default(null),
});
export type Style = z.infer<typeof Style>;

export const DitherAlgorithm = z.enum(['floyd-steinberg', 'atkinson', 'jarvis', 'bayer8', 'none']);
export type DitherAlgorithm = z.infer<typeof DitherAlgorithm>;

export const RenderMode = z.object({
  mode: z.enum(['crisp', 'dither']).default('crisp'),
  /** crisp: a pixel gets the element color when coverage (alpha 0–255) >= threshold */
  threshold: z.number().int().min(1).max(255).default(128),
  dither: z
    .object({
      algorithm: DitherAlgorithm.default('floyd-steinberg'),
      gamma: z.number().min(0.2).max(3).default(1),
      saturation: z.number().min(0).max(3).default(1.4),
      contrast: z.number().min(0).max(3).default(1.1),
    })
    .nullable()
    .default(null),
});
export type RenderMode = z.infer<typeof RenderMode>;

/** Fonts bundled in the repo (the same on client and server, with full Latin diacritics). */
export const FontFamily = z.enum(['DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'DejaVu Sans Condensed']);
export type FontFamily = z.infer<typeof FontFamily>;

const base = {
  id: z.string().min(1).max(64),
  name: z.string().max(120).default(''),
  x: z.number(),
  y: z.number(),
  w: z.number().min(0),
  h: z.number().min(0),
  rotation: z.number().min(-360).max(360).default(0),
  locked: z.boolean().default(false),
  hidden: z.boolean().default(false),
  groupId: z.string().max(64).nullable().default(null),
  style: Style.default(Style.parse({})),
  /** data bindings: { [prop]: expression } (F3) */
  bindings: z.record(z.string(), z.string().max(2000)).default({}),
  visibleIf: z.string().max(2000).nullable().default(null),
  render: RenderMode.default(RenderMode.parse({})),
};

export const RectElement = z.object({ ...base, type: z.literal('rect'), props: z.object({}).default({}) });
export const EllipseElement = z.object({ ...base, type: z.literal('ellipse'), props: z.object({}).default({}) });

/** Line from (x1,y1) to (x2,y2), coordinates relative to the element's (x, y). Color and width from the style. */
export const LineElement = z.object({
  ...base,
  type: z.literal('line'),
  props: z.object({
    x1: z.number().default(0),
    y1: z.number().default(0),
    x2: z.number(),
    y2: z.number(),
  }),
});

export const TextProps = z.object({
  text: z.string().max(10000).default(''),
  font: FontFamily.default('DejaVu Sans'),
  size: z.number().min(4).max(400).default(32),
  bold: z.boolean().default(false),
  italic: z.boolean().default(false),
  color: PaletteColor.default('black'),
  align: z.enum(['left', 'center', 'right']).default('left'),
  valign: z.enum(['top', 'middle', 'bottom']).default('top'),
  lineHeight: z.number().min(0.5).max(4).default(1.3),
  padding: z.number().min(0).max(200).default(0),
  wrap: z.boolean().default(true),
  /** autoscale: the largest size in [minSize, size] at which the text fits the box */
  autoscale: z.boolean().default(false),
  minSize: z.number().min(4).max(400).default(12),
  /** when it does not fit even at minSize: truncate with "…" */
  ellipsis: z.boolean().default(true),
});
export type TextProps = z.infer<typeof TextProps>;

export const TextElement = z.object({ ...base, type: z.literal('text'), props: TextProps });

/**
 * Polygon (also a triangle). Points are normalized 0–1 within the element box, so
 * resizing scales them. Fill/stroke/pattern from the style.
 */
export const PolygonProps = z.object({
  points: z
    .array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]))
    .min(3)
    .max(64)
    .default([
      [0.5, 0],
      [1, 1],
      [0, 1],
    ]),
});
export const PolygonElement = z.object({ ...base, type: z.literal('polygon'), props: PolygonProps.default(PolygonProps.parse({})) });

/** Typography shared by text, date/time and countdown (without the text itself). */
const TypoProps = TextProps.omit({ text: true, autoscale: true, minSize: true, ellipsis: true, wrap: true });

/**
 * Date/time. Format: a preset or a custom pattern with the tokens
 * d dd M MM yyyy H HH mm EEEE (weekday) EEE (short weekday) MMMM (month) MMM (short month).
 * Rendered with the precision it shows (a pattern with minutes = refresh on every wake-up).
 */
export const DateTimeFormat = z.enum(['time', 'date', 'weekday_date', 'long', 'custom']);
export const DateTimeProps = TypoProps.extend({
  format: DateTimeFormat.default('weekday_date'),
  pattern: z.string().max(80).default('EEEE d. MMMM'),
  timeZone: z.string().max(64).default('Europe/Berlin'),
});
export const DateTimeElement = z.object({ ...base, type: z.literal('datetime'), props: DateTimeProps.default(DateTimeProps.parse({})) });

/** Countdown of days to a date (or since it). Template with {n}, e.g. "Until Christmas: {n} days". */
export const CountdownProps = TypoProps.extend({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default('2026-12-24'),
  template: z.string().max(200).default('Until Christmas: {n} days'),
  /** text when the date has come (n = 0) */
  doneText: z.string().max(200).default('Today!'),
  timeZone: z.string().max(64).default('Europe/Berlin'),
});
export const CountdownElement = z.object({ ...base, type: z.literal('countdown'), props: CountdownProps.default(CountdownProps.parse({})) });

/**
 * Board (rules from the original Python prototype): empty = a calm screen, one note =
 * large font (autoscale 88 → 18 px), more = a list with the author's initial and time. The server supplies the data.
 */
/**
 * Weather. The location is picked on a map or by search; coordinates are stored.
 * The server pulls the data from Open-Meteo (shared cache per location), Meteocons icons recolored for the panel.
 */
export const WeatherLocation = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  name: z.string().max(80).default(''),
});
export type WeatherLocation = z.infer<typeof WeatherLocation>;
export const WeatherPreset = z.enum(['current', 'compact', 'today_tomorrow', 'days5', 'days7', 'hourly']);
export type WeatherPreset = z.infer<typeof WeatherPreset>;
/** Rows of a daily weather column (the order on the display is always this one). */
export const WEATHER_DAY_ROWS = ['label', 'icon', 'max', 'min', 'avg', 'precipProb', 'precipSum', 'wind', 'sunrise', 'sunset', 'uv', 'desc'] as const;
export const WeatherDayRow = z.enum(WEATHER_DAY_ROWS);
export type WeatherDayRow = z.infer<typeof WeatherDayRow>;
export const WeatherDayConfig = z.object({
  mode: z.enum(['same', 'custom', 'hidden']).default('same'),
  rows: z.array(WeatherDayRow).max(WEATHER_DAY_ROWS.length).default([]),
});
export type WeatherDayConfig = z.infer<typeof WeatherDayConfig>;
export const WeatherProps = z.object({
  location: WeatherLocation.default({ lat: 22.5431, lon: 114.0579, name: 'Shenzhen' }),
  preset: WeatherPreset.default('current'),
  /** color = color icons, mono = black and white, inverse = white on dark (like "Reverse" in SenseCraft) */
  iconSet: z.enum(['color', 'mono', 'inverse']).default('color'),
  color: PaletteColor.default('black'),
  /** color of the temperature and highlights */
  accent: PaletteColor.default('black'),
  font: FontFamily.default('DejaVu Sans'),
  showLocation: z.boolean().default(true),
  /** "Weather: Open-Meteo.com" right on the display (CC BY 4.0) */
  showSource: z.boolean().default(false),
  /** number of days for the daily presets (Today and tomorrow = 2, otherwise 1–7) */
  days: z.number().int().min(1).max(7).default(5),
  /** number of hours for the hourly preset */
  hours: z.number().int().min(2).max(12).default(8),
  /** which values to show (a choice of fields, not a whole non-editable page) */
  fields: z
    .object({
      icon: z.boolean().default(true),
      temp: z.boolean().default(true),
      description: z.boolean().default(true),
      minmax: z.boolean().default(true),
      apparent: z.boolean().default(true),
      wind: z.boolean().default(true),
      humidity: z.boolean().default(true),
      precipProb: z.boolean().default(true),
      dayLabel: z.boolean().default(true),
      // daily forecast only (off by default, old pages do not change)
      avg: z.boolean().default(false),
      precipSum: z.boolean().default(false),
      windMax: z.boolean().default(false),
      sunrise: z.boolean().default(false),
      sunset: z.boolean().default(false),
      uv: z.boolean().default(false),
    })
    .default({
      icon: true, temp: true, description: true, minmax: true, apparent: true, wind: true, humidity: true, precipProb: true, dayLabel: true,
      avg: false, precipSum: false, windMax: false, sunrise: false, sunset: false, uv: false,
    }),
  /**
   * Daily forecast: settings for each day separately (index 0 = today). A missing day or
   * `same` = rows per `fields`, `custom` = custom rows, `hidden` = the column is left out.
   */
  dayConfig: z.array(WeatherDayConfig).max(7).default([]),
});
export type WeatherProps = z.infer<typeof WeatherProps>;
export const WeatherElement = z.object({ ...base, type: z.literal('weather'), props: WeatherProps.default(WeatherProps.parse({})) });

/** Icon from the library (weather icons for now). Drawn crisp in exact palette colors. The name may be a binding. */
export const IconProps = z.object({
  /** icon name, or a binding, e.g. `{{ weather.days.1.code | weather_icon }}` */
  name: z.string().min(1).max(300),
  set: z.enum(['color', 'mono', 'inverse']).default('color'),
});
export const IconElement = z.object({ ...base, type: z.literal('icon'), props: IconProps });

/** Weather warnings via MeteoAlarm. The user picks the region in the widget. */
export const WarningsProps = z.object({
  /** MeteoAlarm region code (EMMA_ID / geocode), empty = the whole country */
  region: z.object({ code: z.string().max(32).default(''), name: z.string().max(80).default('All regions') }).default({ code: '', name: 'All regions' }),
  /** the lowest level that is shown */
  minLevel: z.enum(['yellow', 'orange', 'red']).default('yellow'),
  showDescription: z.boolean().default(true),
  color: PaletteColor.default('black'),
  font: FontFamily.default('DejaVu Sans'),
  emptyText: z.string().max(120).default('No weather warnings'),
});
export const WarningsElement = z.object({ ...base, type: z.literal('warnings'), props: WarningsProps.default(WarningsProps.parse({})) });

/**
 * Calendar. Sources (Google account, ICS address) are set up in Settings;
 * the widget refers to their ids and picks a view.
 */
export const CalendarProps = z.object({
  /** calendar ids from the server (`<source>/<calendar>`); empty = all enabled */
  calendars: z.array(z.string().max(200)).max(20).default([]),
  /** `days` = days side by side from today (`dayCount`), `two_weeks` = a 2-week grid from Monday */
  view: z.enum(['today_tomorrow', 'agenda', 'days', 'week', 'two_weeks', 'month', 'next']).default('today_tomorrow'),
  /** number of days for the agenda */
  days: z.number().int().min(1).max(35).default(7),
  /** number of columns of the `days` view (1–7 days from today) */
  dayCount: z.number().int().min(1).max(7).default(3),
  showCalendarBar: z.boolean().default(true),
  /** the full event title, even if it wraps to the next line (otherwise "…") */
  wrapTitles: z.boolean().default(true),
  /** agenda columns: 0 = by width, 1 = days stacked, 2 = two columns */
  columns: z.number().int().min(0).max(2).default(0),
  /** hide the titles of private events */
  hidePrivate: z.boolean().default(false),
  color: PaletteColor.default('black'),
  accent: PaletteColor.default('black'),
  font: FontFamily.default('DejaVu Sans'),
  emptyText: z.string().max(120).default('Nothing in the calendar today'),
});
export const CalendarElement = z.object({ ...base, type: z.literal('calendar'), props: CalendarProps.default(CalendarProps.parse({})) });

export const BoardProps = z.object({
  title: z.string().max(40).default('Board'),
  /** header color (the strip with title and date) */
  accent: PaletteColor.default('black'),
  /** header (a narrow strip with title and date) */
  showHeader: z.boolean().default(true),
  /** footer below the line: ◀ previous and next ▶ page (what the white buttons show) */
  showFooter: z.boolean().default(true),
});
export const BoardElement = z.object({ ...base, type: z.literal('board'), props: BoardProps.default(BoardProps.parse({})) });

/** Steps from Garmin (panel from the original Python prototype): a bar with name, count and goal for each person. */
export const StepsProps = z.object({
  title: z.string().max(40).default('Steps'),
  accent: PaletteColor.default('black'),
  /** color of a reached goal */
  doneColor: PaletteColor.default('green'),
  /** header with title and date (the update time is then in the footer) */
  showHeader: z.boolean().default(true),
  /**
   * update time without a header: `inline` = small within the rows (under the first track, adds no
   * height), `top` = a prominent row at the top
   */
  updatedPos: z.enum(['inline', 'top']).default('inline'),
  /** "total" row at the bottom */
  showTotal: z.boolean().default(true),
  /** after how many minutes without a new entry the update time is highlighted as stale */
  staleAfterMin: z.number().int().min(10).max(1440).default(120),
});
export const StepsElement = z.object({ ...base, type: z.literal('steps'), props: StepsProps.default(StepsProps.parse({})) });

/**
 * Kids' savings: each kid's "piggy bank" (piggy, coins, thermometer, mountain, jar)
 * that fills up toward the goal; balance, how much is missing,
 * level, week streak and badges. A parent writes the data (web, ext API), the render gets it ready-made.
 */
export const SavingsProps = z.object({
  title: z.string().max(40).default('Savings'),
  accent: PaletteColor.default('black'),
  /** header (a narrow strip with title and date) */
  showHeader: z.boolean().default(true),
  /**
   * look of each kid's piggy bank: piggy, coin tower, thermometer, mountain climb,
   * jar; `bars` = rows with a bar (always used for a small widget)
   */
  look: z.enum(['piggy', 'coins', 'thermo', 'mountain', 'jar', 'bars']).default('piggy'),
  /** kid ids from savings; empty = all */
  kids: z.array(z.string().max(40)).max(6).default([]),
  /** level, streak and badges under the balance */
  showGame: z.boolean().default(true),
});
export const SavingsElement = z.object({ ...base, type: z.literal('savings'), props: SavingsProps.default(SavingsProps.parse({})) });

/** Image from the server storage (upload, URL, base64). Drawn with dithering. */
export const ImageProps = z.object({
  imageId: z.string().min(1).max(64),
  /** cover = fills the box and crops, contain = the whole image, margins in the background color */
  fit: z.enum(['cover', 'contain']).default('cover'),
  background: PaletteColor.default('white'),
});
export const ImageElement = z.object({ ...base, type: z.literal('image'), props: ImageProps });

// ── F6: components (parity with SenseCraft) ──────────────

/**
 * Analog clock. Shows the render time – a device on battery refreshes it only on wake-up
 * (~20 min), on USB once a minute. The second hand is therefore off by default.
 */
export const ClockProps = z.object({
  /** classic = rim and marks, minimal = no rim, hour marks only, bold = thick rim */
  face: z.enum(['classic', 'minimal', 'bold']).default('classic'),
  numerals: z.enum(['none', 'quarters', 'all']).default('all'),
  /** minute marks (with classic and bold) */
  ticks: z.boolean().default(true),
  showSeconds: z.boolean().default(false),
  /** color of the rim, marks and numerals */
  dialColor: PaletteColor.default('black'),
  hourHand: PaletteColor.default('black'),
  minuteHand: PaletteColor.default('black'),
  secondHand: PaletteColor.default('red'),
  font: FontFamily.default('DejaVu Sans'),
  timeZone: z.string().max(64).default('Europe/Berlin'),
});
export const ClockElement = z.object({ ...base, type: z.literal('clock'), props: ClockProps.default(ClockProps.parse({})) });

/** QR code. The content may have `{{ … }}` bindings; modules are whole px (sharp edges). */
export const QrProps = z.object({
  content: z.string().max(2000).default('https://example.com'),
  ecLevel: z.enum(['L', 'M', 'Q', 'H']).default('M'),
  color: PaletteColor.default('black'),
  /** background including the quiet zone (null = transparent) */
  background: PaletteColor.nullable().default('white'),
  /** quiet zone in modules */
  quietZone: z.number().int().min(0).max(8).default(2),
});
export const QrElement = z.object({ ...base, type: z.literal('qr'), props: QrProps.default(QrProps.parse({})) });

/** Barcode Code 128 (any ASCII text) or EAN-13 (12–13 digits, the check digit is computed). */
export const BarcodeProps = z.object({
  format: z.enum(['code128', 'ean13']).default('code128'),
  content: z.string().max(200).default('EINK-2026'),
  showText: z.boolean().default(true),
  color: PaletteColor.default('black'),
  background: PaletteColor.nullable().default('white'),
  font: FontFamily.default('DejaVu Sans Mono'),
});
export const BarcodeElement = z.object({ ...base, type: z.literal('barcode'), props: BarcodeProps.default(BarcodeProps.parse({})) });

/**
 * Chart from an array in the bindings (e.g. `weather.hours`). `value` and `label` are expressions over one
 * array item (the same filters as bindings, e.g. `time | date("H")`).
 */
export const ChartProps = z.object({
  kind: z.enum(['line', 'bar', 'sparkline']).default('line'),
  data: z.string().max(200).default('weather.hours'),
  value: z.string().max(200).default('temperature'),
  label: z.string().max(200).default('time | date("H")'),
  /** at most this many items from the start of the array */
  limit: z.number().int().min(2).max(200).default(12),
  /** Y axis range; null = from the data */
  min: z.number().nullable().default(null),
  max: z.number().nullable().default(null),
  color: PaletteColor.default('red'),
  axisColor: PaletteColor.default('black'),
  showAxis: z.boolean().default(true),
  showValues: z.boolean().default(false),
  decimals: z.number().int().min(0).max(3).default(0),
  lineWidth: z.number().min(1).max(16).default(3),
  fontSize: z.number().min(8).max(64).default(16),
  font: FontFamily.default('DejaVu Sans'),
  emptyText: z.string().max(120).default('No data'),
});
export const ChartElement = z.object({ ...base, type: z.literal('chart'), props: ChartProps.default(ChartProps.parse({})) });

/** Table column: `field` is an expression over the item (e.g. `title` or `start | date("HH:mm")`). */
export const TableColumn = z.object({
  field: z.string().max(200),
  header: z.string().max(80).default(''),
  /** width in px; 0 = an equal share of the rest */
  width: z.number().min(0).max(2000).default(0),
  align: z.enum(['left', 'center', 'right']).default('left'),
});
export type TableColumn = z.infer<typeof TableColumn>;

/** Shared by table and list: source, row count, zebra, font. */
const RowsProps = {
  data: z.string().max(200).default('calendar.events'),
  rowLimit: z.number().int().min(1).max(60).default(8),
  /** none, color = solid color on every other row, dots = sparse dots (light tone) */
  zebra: z.enum(['none', 'color', 'dots']).default('none'),
  zebraColor: PaletteColor.default('yellow'),
  /** lines between rows (null = no lines) */
  lineColor: PaletteColor.nullable().default(null),
  color: PaletteColor.default('black'),
  fontSize: z.number().min(8).max(96).default(22),
  font: FontFamily.default('DejaVu Sans'),
  emptyText: z.string().max(120).default('Nothing to show'),
};

export const TableProps = z.object({
  ...RowsProps,
  columns: z
    .array(TableColumn)
    .min(1)
    .max(12)
    .default([
      { field: 'start | date("d MMM HH:mm")', header: 'When', width: 180, align: 'left' },
      { field: 'title', header: 'Event', width: 0, align: 'left' },
    ]),
  showHeader: z.boolean().default(true),
  headerFill: PaletteColor.default('black'),
});
export const TableElement = z.object({ ...base, type: z.literal('table'), props: TableProps.default(TableProps.parse({})) });

/** List: one row per item from a template with bindings over the item (`{{ text }}`). */
export const ListProps = z.object({
  ...RowsProps,
  data: z.string().max(200).default('board.notes'),
  template: z.string().max(500).default('{{ text }}'),
  bullet: z.enum(['none', 'dot', 'dash', 'number', 'check']).default('dot'),
  bulletColor: PaletteColor.default('red'),
});
export const ListElement = z.object({ ...base, type: z.literal('list'), props: ListProps.default(ListProps.parse({})) });

/** Gauge threshold: a value >= from gets the color (the last match wins). */
export const GaugeThreshold = z.object({ from: z.number(), color: PaletteColor });
export const GaugeProps = z.object({
  /** value: a number or a binding, e.g. `{{ device.battery }}` */
  value: z.string().max(500).default('{{ device.battery }}'),
  min: z.number().default(0),
  max: z.number().default(100),
  shape: z.enum(['arc', 'bar']).default('arc'),
  thresholds: z
    .array(GaugeThreshold)
    .max(8)
    .default([
      { from: 0, color: 'red' },
      { from: 20, color: 'yellow' },
      { from: 50, color: 'green' },
    ]),
  /** track color (drawn with sparse dots) */
  trackColor: PaletteColor.default('black'),
  /** arc/bar thickness in px; 0 = by size */
  thickness: z.number().min(0).max(200).default(0),
  showValue: z.boolean().default(true),
  unit: z.string().max(12).default('%'),
  decimals: z.number().int().min(0).max(3).default(0),
  label: z.string().max(60).default('Battery'),
  showMinMax: z.boolean().default(true),
  color: PaletteColor.default('black'),
  font: FontFamily.default('DejaVu Sans'),
});
export const GaugeElement = z.object({ ...base, type: z.literal('gauge'), props: GaugeProps.default(GaugeProps.parse({})) });

/**
 * Photo album: one of the uploaded images per time window (the next one every N minutes).
 * On battery the change shows at the next wake-up after the window ends.
 */
export const AlbumProps = z.object({
  images: z.array(z.string().min(1).max(64)).max(100).default([]),
  intervalMin: z.number().int().min(1).max(10080).default(60),
  order: z.enum(['sequence', 'shuffle']).default('sequence'),
  fit: z.enum(['cover', 'contain']).default('cover'),
  background: PaletteColor.default('white'),
});
export const AlbumElement = z.object({ ...base, type: z.literal('album'), props: AlbumProps.default(AlbumProps.parse({})) });

/**
 * Button hints: what a short press of a physical button shows (per the device playlist and
 * button map), e.g. "◀ Steps" and "Calendar ▶". The server fills it in at render time.
 * `left_right` = left white on the left and right white on the right in one element; others = one button.
 */
export const ButtonsProps = z.object({
  keys: z.enum(['left_right', 'left', 'right', 'green']).default('left_right'),
  /** arrows ◀ ▶ (green: ●) */
  arrows: z.boolean().default(true),
  size: z.number().int().min(10).max(72).default(22),
  bold: z.boolean().default(true),
  color: PaletteColor.default('black'),
  font: FontFamily.default('DejaVu Sans'),
});
export const ButtonsElement = z.object({ ...base, type: z.literal('buttons'), props: ButtonsProps.default(ButtonsProps.parse({})) });

export const Element = z.discriminatedUnion('type', [
  RectElement,
  EllipseElement,
  LineElement,
  TextElement,
  PolygonElement,
  DateTimeElement,
  CountdownElement,
  BoardElement,
  StepsElement,
  SavingsElement,
  ImageElement,
  WeatherElement,
  IconElement,
  WarningsElement,
  CalendarElement,
  ClockElement,
  QrElement,
  BarcodeElement,
  ChartElement,
  TableElement,
  ListElement,
  GaugeElement,
  AlbumElement,
  ButtonsElement,
]);
export type Element = z.infer<typeof Element>;
export type ElementInput = z.input<typeof Element>;
export type ElementType = Element['type'];

export const DEVICE_PROFILES = {
  e1002: { width: 800, height: 480 },
} as const;
export const DeviceProfile = z.enum(['e1002']);
export type DeviceProfile = z.infer<typeof DeviceProfile>;

/**
 * Page data sources: available under their name in bindings
 * `{{ name.field | filter }}` in text and in `visibleIf`. The server pulls the data.
 */
export const SourceId = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, 'Source name: lowercase letters, digits and _ (e.g. weather)');
/** id of a custom source in the server registry (`/api/sources`) */
export const CustomSourceId = z.string().regex(/^src_[0-9a-f]{12}$/);
export const DataSource = z.discriminatedUnion('type', [
  z.object({ type: z.literal('weather'), location: WeatherLocation }),
  z.object({ type: z.literal('device') }),
  z.object({ type: z.literal('board') }),
  z.object({ type: z.literal('steps') }),
  z.object({ type: z.literal('push'), key: z.string().regex(/^[\w.-]{1,64}$/) }),
  z.object({ type: z.literal('calendar'), calendars: z.array(z.string().max(200)).max(20).default([]) }),
  z.object({ type: z.literal('warnings'), region: z.string().max(32).default('') }),
  /** custom source from the registry (HTTP/JSON or incoming webhook), managed by an admin */
  z.object({ type: z.literal('custom'), source: CustomSourceId }),
  /** Garmin Connect connector: today's steps and recent activities */
  z.object({ type: z.literal('garmin') }),
  /** kids' savings: balances, goals, levels */
  z.object({ type: z.literal('savings') }),
]);
export type DataSource = z.infer<typeof DataSource>;

export const Page = z.object({
  schemaVersion: z.literal(SCENE_SCHEMA_VERSION).default(SCENE_SCHEMA_VERSION),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  profile: DeviceProfile.default('e1002'),
  /** landscape = 800x480; portrait = a 480x800 canvas, rotated into the frame at render time */
  orientation: z.enum(['landscape', 'portrait']).default('landscape'),
  background: PaletteColor.default('white'),
  grid: z
    .object({ size: z.number().int().min(1).max(200).default(8), show: z.boolean().default(true), snap: z.boolean().default(true) })
    .default({ size: 8, show: true, snap: true }),
  elements: z.array(Element).max(2000).default([]),
  script: z.string().max(100000).nullable().default(null),
  sources: z.record(SourceId, DataSource).default({}),
});
export type Page = z.infer<typeof Page>;
export type PageInput = z.input<typeof Page>;

/** Page canvas size in pixels per profile and orientation. */
export function canvasSize(page: Pick<Page, 'profile' | 'orientation'>): { width: number; height: number } {
  const p = DEVICE_PROFILES[page.profile];
  return page.orientation === 'portrait' ? { width: p.height, height: p.width } : { width: p.width, height: p.height };
}
