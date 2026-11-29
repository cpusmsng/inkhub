import { integer, primaryKey, sqliteTable, text, blob, index } from 'drizzle-orm/sqlite-core';

/**
 * Drizzle schema. The tables are created by the SQL migrations in `migrations.ts` (PRAGMA user_version);
 * this schema only describes them for queries. When changing, update BOTH places.
 * Times are ISO 8601 in UTC.
 */

export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  mac: text('mac').notNull().unique(),
  model: text('model').notNull(),
  fw: text('fw'),
  tokenHash: text('token_hash').notNull(),
  createdAt: text('created_at').notNull(),
  revokedAt: text('revoked_at'),
  lastSeenAt: text('last_seen_at'),
  nextWakeAt: text('next_wake_at'),
  /** the etag the device last reported as shown */
  shownEtag: text('shown_etag'),
  shownAt: text('shown_at'),
  /** power: auto (by USB from the PMIC), always_online, battery */
  powerMode: text('power_mode').notNull().default('auto'),
  syncIntervalS: integer('sync_interval_s').notNull().default(1200),
  minRefreshS: integer('min_refresh_s').notNull().default(180),
  /** panel init: seeed (Seeed driver) or short (GxEPD2) – ghosting test */
  panelInit: text('panel_init').notNull().default('seeed'),
  /** the "refresh" button first clears the panel, then draws (against ghosting) */
  cleanOnRefresh: integer('clean_on_refresh', { mode: 'boolean' }).notNull().default(true),
  /** the board wins over the playlist while it has something on it */
  // off by default (migration 11); the DB column still has DEFAULT 1, so it is set on pairing
  boardFirst: integer('board_first', { mode: 'boolean' }).notNull().default(false),
  /** when the device was declared offline (webhook device.offline), null = online */
  offlineSince: text('offline_since'),
  /** webhook device.battery_low sent (again only after charging above 30 %) */
  batteryLow: integer('battery_low', { mode: 'boolean' }).notNull().default(false),
  /** battery health summary (JSON `BatteryHealth`, services/battery.ts), migration 10 */
  batteryHealth: text('battery_health'),
  /** last webhook device.battery_warning (at most once per 24 h) */
  batteryWarnedAt: text('battery_warned_at'),
  /** boot_count of the last recorded reset (the report repeats until the server accepts it) */
  lastResetBoot: integer('last_reset_boot'),
  /** jingle for new information on the display (new note, message); none = silent */
  soundNew: text('sound_new').notNull().default('none'),
  /** quiet hours HH:MM–HH:MM (no sound) */
  quietStart: text('quiet_start').notNull().default('22:00'),
  quietEnd: text('quiet_end').notNull().default('07:00'),
  /** playlist: JSON `[{pageId, durationS}]` (migration 8; before that an array of ids); empty = all published */
  playlist: text('playlist').notNull().default('[]'),
  playlistIndex: integer('playlist_index').notNull().default(0),
  /** manual | wake | time (packages/protocol schedule.ts) */
  rotation: text('rotation').notNull().default('manual'),
  /** when the current item started showing (time rotation) */
  playlistStartedAt: text('playlist_started_at'),
  /** day and time rules, JSON `ScheduleRule[]`, order = priority */
  rules: text('rules').notNull().default('[]'),
  /** manually selected page (the "show page" button) until `overrideUntil`; null + until = rules paused */
  overridePage: text('override_page'),
  overrideUntil: text('override_until'),
  /** overrides of the default button map, JSON `{"KEY0.short": {action}}` */
  buttons: text('buttons').notNull().default('{}'),
  /** no refresh during quiet hours, the device sleeps until they end */
  quietSleep: integer('quiet_sleep', { mode: 'boolean' }).notNull().default(true),
  /** battery saver: < 20 % 2× interval, < 10 % once every 2 h */
  batterySaver: integer('battery_saver', { mode: 'boolean' }).notNull().default(true),
  /** below 20 % battery a small badge in the top right corner of every frame */
  lowBatteryBadge: integer('low_battery_badge', { mode: 'boolean' }).notNull().default(true),
  /** OTA: null = follow the global target, 'none' = never, otherwise a version */
  otaTarget: text('ota_target'),
  /** on battery OTA only above this percentage */
  otaMinBattery: integer('ota_min_battery').notNull().default(40),
  otaFailVersion: text('ota_fail_version'),
  otaFailCount: integer('ota_fail_count').notNull().default(0),
  otaFailAt: text('ota_fail_at'),
  otaOfferedAt: text('ota_offered_at'),
  configRev: integer('config_rev').notNull().default(1),
  lastTelemetry: text('last_telemetry'),
  lastUsb: integer('last_usb', { mode: 'boolean' }),
});

export const pairings = sqliteTable('pairings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mac: text('mac').notNull(),
  code: text('code').notNull(),
  fw: text('fw').notNull(),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
  /** after confirmation in the UI: id of the device created/linked on the next device request */
  approvedAt: text('approved_at'),
  approvedBy: text('approved_by'),
  deviceName: text('device_name'),
});

export const pages = sqliteTable('pages', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  /** published version (shown on the display); null = unpublished */
  published: text('published'),
  publishedVersion: integer('published_version').notNull().default(0),
  draft: text('draft').notNull(),
  updatedAt: text('updated_at').notNull(),
  updatedBy: text('updated_by'),
});

export const pageVersions = sqliteTable(
  'page_versions',
  {
    pageId: text('page_id').notNull(),
    version: integer('version').notNull(),
    json: text('json').notNull(),
    createdAt: text('created_at').notNull(),
    createdBy: text('created_by'),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.version] })],
);

/** frames are content-addressed (etag) */
export const frames = sqliteTable('frames', {
  etag: text('etag').primaryKey(),
  eif: blob('eif', { mode: 'buffer' }).notNull(),
  pageId: text('page_id'),
  createdAt: text('created_at').notNull(),
  lastUsedAt: text('last_used_at').notNull(),
});

export const telemetry = sqliteTable(
  'telemetry',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    deviceId: text('device_id').notNull(),
    at: text('at').notNull(),
    json: text('json').notNull(),
  },
  (t) => [index('idx_telemetry_device_at').on(t.deviceId, t.at)],
);

export const deviceEvents = sqliteTable('device_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  deviceId: text('device_id').notNull(),
  at: text('at').notNull(),
  kind: text('kind').notNull(),
  detail: text('detail').notNull(),
});

export const auditLog = sqliteTable('audit_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: text('at').notNull(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  detail: text('detail').notNull().default('{}'),
});

/** Board: active = archived_at IS NULL. */
export const boardMessages = sqliteTable(
  'board_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    text: text('text').notNull(),
    sender: text('sender').notNull(),
    title: text('title'),
    /** hermes, web, import, voice (voice note transcript) */
    source: text('source').notNull().default('web'),
    createdAt: text('created_at').notNull(),
    shownAt: text('shown_at'),
    archivedAt: text('archived_at'),
    archivedBy: text('archived_by'),
    /** sound when shown; null = device setting */
    sound: text('sound'),
  },
  (t) => [index('idx_board_active').on(t.archivedAt, t.id)],
);

/** Web login sessions (AUTH_MODE=password); the cookie holds the token, the DB only its SHA-256. */
export const sessions = sqliteTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  role: text('role', { enum: ['admin', 'member'] }).notNull(),
  createdAt: text('created_at').notNull(),
  lastSeenAt: text('last_seen_at').notNull(),
  expiresAt: text('expires_at').notNull(),
});

/** Small key-value store: steps, Push data, settings. */
export const kv = sqliteTable('kv', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Full-screen messages and images: they take over the display for a while. */
export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    /** text, image, page */
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    /** JSON: TextMessageSpec | {imageId, fit, dither, caption} | {pageId} */
    spec: text('spec').notNull(),
    author: text('author').notNull(),
    source: text('source').notNull(),
    createdAt: text('created_at').notNull(),
    startsAt: text('starts_at').notNull(),
    endsAt: text('ends_at'),
    untilAck: integer('until_ack', { mode: 'boolean' }).notNull().default(false),
    beep: integer('beep', { mode: 'boolean' }).notNull().default(false),
    canceledAt: text('canceled_at'),
    canceledBy: text('canceled_by'),
    shownAt: text('shown_at'),
    ackedAt: text('acked_at'),
    /** etag of the message frame (for the "Shown at HH:MM" state) */
    frameEtag: text('frame_etag'),
    /** sound when shown; null = device setting (beep=true and a silent device → notify) */
    sound: text('sound'),
  },
  (t) => [index('idx_messages_created').on(t.createdAt)],
);

export const images = sqliteTable('images', {
  id: text('id').primaryKey(),
  createdAt: text('created_at').notNull(),
  author: text('author').notNull(),
  source: text('source').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  bytes: integer('bytes').notNull(),
  originalName: text('original_name'),
});

export const quickMessages = sqliteTable('quick_messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  text: text('text').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
});

export const webhookOutbox = sqliteTable('webhook_outbox', {
  id: text('id').primaryKey(),
  event: text('event').notNull(),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  nextAt: text('next_at'),
  deliveredAt: text('delivered_at'),
  failedAt: text('failed_at'),
  lastError: text('last_error'),
});

/** Idempotency-Key for POST in the ext API (24 h). */
export const idempotency = sqliteTable('idempotency', {
  key: text('key').primaryKey(),
  status: integer('status').notNull(),
  body: text('body').notNull(),
  createdAt: text('created_at').notNull(),
});

/** Secrets vault (AES-256-GCM, `services/secrets.ts`); the value never goes to the browser. */
export const secrets = sqliteTable('secrets', {
  /** e.g. `calendar:ics:<source>`, `calendar:google:<source>` */
  id: text('id').primaryKey(),
  /** `v1:<base64(iv|tag|ct)>` */
  value: text('value').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Calendar source: an ICS address or a connected Google account. */
export const calendarSources = sqliteTable('calendar_sources', {
  id: text('id').primaryKey(),
  /** ics | google */
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  /** Google account (e-mail of the primary calendar) */
  account: text('account'),
  /** pending | ok | error | reauth */
  status: text('status').notNull().default('pending'),
  lastSyncAt: text('last_sync_at'),
  lastSuccessAt: text('last_success_at'),
  lastError: text('last_error'),
  lastErrorAt: text('last_error_at'),
  /** when the calendar list was last fetched (Google calendarList) */
  calendarsSyncedAt: text('calendars_synced_at'),
  createdAt: text('created_at').notNull(),
  createdBy: text('created_by'),
});

/** Calendars of a source with selection, short name and palette color. ICS has one calendar `main`. */
export const calendarCalendars = sqliteTable(
  'calendar_calendars',
  {
    sourceId: text('source_id').notNull(),
    calendarId: text('calendar_id').notNull(),
    name: text('name').notNull(),
    remoteName: text('remote_name').notNull(),
    color: text('color').notNull(),
    /** Google backgroundColor (#rrggbb) – the suggested color is based on it */
    remoteColor: text('remote_color'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    /** Google nextSyncToken (incremental sync) */
    syncToken: text('sync_token'),
    /** local day of the last full sync (the window today to +35 days moves) */
    fullSyncDay: text('full_sync_day'),
    syncedAt: text('synced_at'),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.calendarId] })],
);

/** Event cache; the renderer reads only from here. Times ISO UTC, end exclusive. */
export const calendarEvents = sqliteTable(
  'calendar_events',
  {
    sourceId: text('source_id').notNull(),
    calendarId: text('calendar_id').notNull(),
    eventId: text('event_id').notNull(),
    title: text('title').notNull(),
    startAt: text('start_at').notNull(),
    endAt: text('end_at').notNull(),
    allDay: integer('all_day', { mode: 'boolean' }).notNull().default(false),
    location: text('location'),
    private: integer('private', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.calendarId, t.eventId] }), index('idx_calendar_events_start').on(t.startAt)],
);

/**
 * Custom data source: HTTP/JSON (the server pulls at an interval) or webhook
 * (an external system sends JSON to `/api/hook/<id>`). The secret part of authentication and the webhook
 * token are in the vault (`source:auth:<id>`, `source:hook:<id>`), not here.
 */
export const customSources = sqliteTable('custom_sources', {
  /** `src_<12 hex>` */
  id: text('id').primaryKey(),
  /** http | webhook */
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  /** JSON: method, URL, query, headers, body, auth type (without the secret), format, interval */
  config: text('config').notNull().default('{}'),
  /** `function transform(response, ctx) { … }` (QuickJS) */
  transform: text('transform'),
  /** pending | ok | error */
  status: text('status').notNull().default('pending'),
  /** last successful data (transform result) as JSON */
  data: text('data'),
  /** last parsed response / received body (for the field tree), if up to 256 kB */
  raw: text('raw'),
  /** incremented on every change of `data` */
  dataRev: integer('data_rev').notNull().default(0),
  lastSyncAt: text('last_sync_at'),
  lastSuccessAt: text('last_success_at'),
  lastError: text('last_error'),
  lastErrorAt: text('last_error_at'),
  createdAt: text('created_at').notNull(),
  createdBy: text('created_by'),
  updatedAt: text('updated_at').notNull(),
});

/** My widgets (F6): `json` = { elements, sources } with elements shifted to (0, 0). */
export const widgets = sqliteTable('widgets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  json: text('json').notNull(),
  createdAt: text('created_at').notNull(),
  /** author e-mail; the author or an admin may change and delete it */
  createdBy: text('created_by'),
  updatedAt: text('updated_at').notNull(),
});

/** Uploaded firmware for OTA and the web flasher; files in `DATA_DIR/firmware/`. */
export const firmware = sqliteTable('firmware', {
  version: text('version').primaryKey(),
  /** app (`firmware.bin`) for OTA */
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  /** merged image (bootloader + partitions + boot_app0 + app) for the web flasher */
  mergedSize: integer('merged_size'),
  mergedSha256: text('merged_sha256'),
  note: text('note'),
  createdAt: text('created_at').notNull(),
  createdBy: text('created_by'),
});

/**
 * Voice notes (migration 9): recording in `DATA_DIR/voice/<id>.ogg`, transcript from OpenAI.
 * status: pending (waiting for the transcript), done, error, no_key (OPENAI_API_KEY missing).
 */
export const voiceNotes = sqliteTable(
  'voice_notes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    deviceId: text('device_id'),
    deviceName: text('device_name').notNull(),
    createdAt: text('created_at').notNull(),
    durationMs: integer('duration_ms').notNull(),
    bytes: integer('bytes').notNull(),
    status: text('status').notNull().default('pending'),
    text: text('text'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    model: text('model'),
    transcribedAt: text('transcribed_at'),
    /** the board note with the transcript (null = none, e.g. silence or a command) */
    boardMessageId: integer('board_message_id'),
  },
  (t) => [index('idx_voice_notes_created').on(t.createdAt)],
);

/** Connectors from the catalog (Garmin, …): state, settings, last data. Tokens are in `secrets`. */
export const connectors = sqliteTable('connectors', {
  id: text('id').primaryKey(),
  /** disconnected | ok | error | reauth | pending */
  status: text('status').notNull().default('disconnected'),
  account: text('account'),
  config: text('config').notNull().default('{}'),
  data: text('data'),
  lastSyncAt: text('last_sync_at'),
  lastSuccessAt: text('last_success_at'),
  lastError: text('last_error'),
  lastErrorAt: text('last_error_at'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Kids savings (migration 13): a kid with the current goal. */
export const savingsKids = sqliteTable('savings_kids', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  color: text('color').notNull().default('green'),
  sort: integer('sort').notNull().default(0),
  goalName: text('goal_name'),
  goalCents: integer('goal_cents'),
  /** `YYYY-MM` of the last credited interest */
  interestMonth: text('interest_month'),
  createdAt: text('created_at').notNull(),
  archivedAt: text('archived_at'),
});

/** Transaction: deposit | withdraw | goal | interest | bonus; signed amount in cents. */
export const savingsTx = sqliteTable(
  'savings_tx',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kidId: text('kid_id').notNull(),
    at: text('at').notNull(),
    kind: text('kind').notNull(),
    amountCents: integer('amount_cents').notNull(),
    note: text('note'),
    createdBy: text('created_by').notNull(),
  },
  (t) => [index('idx_savings_tx_kid_at').on(t.kidId, t.at)],
);

export const savingsBadges = sqliteTable(
  'savings_badges',
  {
    kidId: text('kid_id').notNull(),
    badge: text('badge').notNull(),
    at: text('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.kidId, t.badge] })],
);
