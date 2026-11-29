/**
 * SQL migrations. Array index + 1 = PRAGMA user_version after applying it.
 * Never change an existing migration, add a new one at the end.
 */
export const MIGRATIONS: string[] = [
  // 1: F1 skeleton
  `
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mac TEXT NOT NULL UNIQUE,
    model TEXT NOT NULL,
    fw TEXT,
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    last_seen_at TEXT,
    next_wake_at TEXT,
    shown_etag TEXT,
    shown_at TEXT,
    power_mode TEXT NOT NULL DEFAULT 'auto',
    sync_interval_s INTEGER NOT NULL DEFAULT 1200,
    min_refresh_s INTEGER NOT NULL DEFAULT 180,
    playlist TEXT NOT NULL DEFAULT '[]',
    playlist_index INTEGER NOT NULL DEFAULT 0,
    config_rev INTEGER NOT NULL DEFAULT 1,
    last_telemetry TEXT,
    last_usb INTEGER
  );
  CREATE UNIQUE INDEX idx_devices_token ON devices (token_hash);

  CREATE TABLE pairings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mac TEXT NOT NULL,
    code TEXT NOT NULL,
    fw TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    approved_at TEXT,
    approved_by TEXT,
    device_name TEXT
  );
  CREATE INDEX idx_pairings_code ON pairings (code);

  CREATE TABLE pages (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    published TEXT,
    published_version INTEGER NOT NULL DEFAULT 0,
    draft TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT
  );

  CREATE TABLE page_versions (
    page_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT,
    PRIMARY KEY (page_id, version)
  );

  CREATE TABLE frames (
    etag TEXT PRIMARY KEY,
    eif BLOB NOT NULL,
    page_id TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  );

  CREATE TABLE telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    at TEXT NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX idx_telemetry_device_at ON telemetry (device_id, at);

  CREATE TABLE device_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  `,
  // 2: panel settings (ghosting, 2026-11-08)
  `
  ALTER TABLE devices ADD COLUMN panel_init TEXT NOT NULL DEFAULT 'seeed';
  ALTER TABLE devices ADD COLUMN clean_on_refresh INTEGER NOT NULL DEFAULT 1;
  `,
  // 3: F4 – board, messages, images, webhooks, idempotency
  `
  CREATE TABLE board_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    sender TEXT NOT NULL,
    title TEXT,
    source TEXT NOT NULL DEFAULT 'web',
    created_at TEXT NOT NULL,
    shown_at TEXT,
    archived_at TEXT,
    archived_by TEXT
  );
  CREATE INDEX idx_board_active ON board_messages (archived_at, id);

  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    spec TEXT NOT NULL,
    author TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    until_ack INTEGER NOT NULL DEFAULT 0,
    beep INTEGER NOT NULL DEFAULT 0,
    canceled_at TEXT,
    canceled_by TEXT,
    shown_at TEXT,
    acked_at TEXT,
    frame_etag TEXT
  );
  CREATE INDEX idx_messages_created ON messages (created_at);

  CREATE TABLE images (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    author TEXT NOT NULL,
    source TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    original_name TEXT
  );

  CREATE TABLE quick_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO quick_messages (text, sort_order) VALUES
    ('Dinner is ready', 0), ('On my way', 1), ('Buy milk', 2);

  CREATE TABLE webhook_outbox (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT,
    delivered_at TEXT,
    failed_at TEXT,
    last_error TEXT
  );

  CREATE TABLE idempotency (
    key TEXT PRIMARY KEY,
    status INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  ALTER TABLE devices ADD COLUMN board_first INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE devices ADD COLUMN offline_since TEXT;
  ALTER TABLE devices ADD COLUMN battery_low INTEGER NOT NULL DEFAULT 0;
  `,
  // 4: sounds for new information, quiet hours
  `
  ALTER TABLE devices ADD COLUMN sound_new TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE devices ADD COLUMN quiet_start TEXT NOT NULL DEFAULT '22:00';
  ALTER TABLE devices ADD COLUMN quiet_end TEXT NOT NULL DEFAULT '07:00';
  ALTER TABLE messages ADD COLUMN sound TEXT;
  ALTER TABLE board_messages ADD COLUMN sound TEXT;
  `,
  // 5: F3 – secrets vault, calendar (ICS and Google) with an event cache
  `
  CREATE TABLE secrets (
    id TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE calendar_sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    account TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    last_sync_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    last_error_at TEXT,
    calendars_synced_at TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT
  );

  CREATE TABLE calendar_calendars (
    source_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    name TEXT NOT NULL,
    remote_name TEXT NOT NULL,
    color TEXT NOT NULL,
    remote_color TEXT,
    enabled INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    sync_token TEXT,
    full_sync_day TEXT,
    synced_at TEXT,
    PRIMARY KEY (source_id, calendar_id)
  );

  CREATE TABLE calendar_events (
    source_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    title TEXT NOT NULL,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    private INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source_id, calendar_id, event_id)
  );
  CREATE INDEX idx_calendar_events_start ON calendar_events (start_at);
  `,
  // 6: custom data sources (HTTP/JSON and incoming webhook), spec 10.1–10.4
  `
  CREATE TABLE custom_sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    transform TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    data TEXT,
    raw TEXT,
    data_rev INTEGER NOT NULL DEFAULT 0,
    last_sync_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    last_error_at TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  // 7: F6 – My widgets (a saved selection of elements including data sources)
  `
  CREATE TABLE widgets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  // 8: F5 – playlist with durations, rules, rotation, buttons, power, OTA
  `
  UPDATE devices SET playlist = (
    SELECT json_group_array(json_object('pageId', value, 'durationS', NULL))
    FROM (SELECT value FROM json_each(devices.playlist) WHERE type = 'text' ORDER BY key)
  ) WHERE json_valid(playlist) AND json_type(playlist) = 'array';
  ALTER TABLE devices ADD COLUMN rotation TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE devices ADD COLUMN playlist_started_at TEXT;
  ALTER TABLE devices ADD COLUMN rules TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE devices ADD COLUMN override_page TEXT;
  ALTER TABLE devices ADD COLUMN override_until TEXT;
  ALTER TABLE devices ADD COLUMN buttons TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE devices ADD COLUMN quiet_sleep INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE devices ADD COLUMN battery_saver INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE devices ADD COLUMN ota_target TEXT;
  ALTER TABLE devices ADD COLUMN ota_min_battery INTEGER NOT NULL DEFAULT 40;
  ALTER TABLE devices ADD COLUMN ota_fail_version TEXT;
  ALTER TABLE devices ADD COLUMN ota_fail_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE devices ADD COLUMN ota_fail_at TEXT;
  ALTER TABLE devices ADD COLUMN ota_offered_at TEXT;

  CREATE TABLE firmware (
    version TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    merged_size INTEGER,
    merged_sha256 TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT
  );
  `,
  // 9: voice notes (push-to-talk on the green button, transcription via OpenAI)
  `
  CREATE TABLE voice_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT,
    device_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    text TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    transcribed_at TEXT,
    board_message_id INTEGER
  );
  CREATE INDEX idx_voice_notes_created ON voice_notes (created_at);
  `,
  // 10: battery and restarts (firmware 0.3.1): battery health summary, webhook once a day,
  // `reset` events; older starts are filled in from telemetry (firmware < 0.3.1 sent
  // wake_reason power_on on every reset, without telling the cause apart)
  `
  ALTER TABLE devices ADD COLUMN battery_health TEXT;
  ALTER TABLE devices ADD COLUMN battery_warned_at TEXT;
  ALTER TABLE devices ADD COLUMN last_reset_boot INTEGER;
  CREATE INDEX idx_device_events_device_kind_at ON device_events (device_id, kind, at);
  INSERT INTO device_events (device_id, at, kind, detail)
    SELECT device_id, at, 'reset',
      json_object('reason', 'power_on', 'legacy', json('true'), 'usb', json -> '$.usb',
                  'rest_mv', json -> '$.battery_mv', 'fw', json ->> '$.fw')
    FROM telemetry
    WHERE json_valid(json) AND json ->> '$.wake_reason' = 'power_on' AND json ->> '$.reset_reason' IS NULL;
  `,
  // 11: "Board first while it has notes" off by default (on existing
  // devices too – it is turned on in Settings)
  `
  UPDATE devices SET board_first = 0;
  `,
  // 12: connectors (catalog in Data sources): connection state, settings and last data;
  // tokens are in the `secrets` vault (`connector:<id>:tokens`)
  `
  CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'disconnected',
    account TEXT,
    config TEXT NOT NULL DEFAULT '{}',
    data TEXT,
    last_sync_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    last_error_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 13: kids savings: kids with a goal, transactions (signed cents), earned badges
  `
  CREATE TABLE savings_kids (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'green',
    sort INTEGER NOT NULL DEFAULT 0,
    goal_name TEXT,
    goal_cents INTEGER,
    interest_month TEXT,
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE savings_tx (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kid_id TEXT NOT NULL,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    note TEXT,
    created_by TEXT NOT NULL
  );
  CREATE INDEX idx_savings_tx_kid_at ON savings_tx (kid_id, at);
  CREATE TABLE savings_badges (
    kid_id TEXT NOT NULL,
    badge TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (kid_id, badge)
  );
  `,
  // 14: low battery badge in the display corner (on by default)
  `ALTER TABLE devices ADD COLUMN low_battery_badge INTEGER NOT NULL DEFAULT 1;`,
  // 15: built-in web login (AUTH_MODE=password): only the SHA-256 of the session token is stored
  `
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX idx_sessions_expires ON sessions (expires_at);
  `,
];
