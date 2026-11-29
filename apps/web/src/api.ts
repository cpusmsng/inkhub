/** API client. The browser sends the `session` cookie itself (same origin). */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new ApiError(401, 'Not signed in');
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
  return data as T;
}

export interface CalendarView {
  id: string;
  calendarId: string;
  name: string;
  remoteName: string;
  color: string;
  suggestedColor: string;
  enabled: boolean;
  syncedAt: string | null;
}

export interface CalendarSourceView {
  id: string;
  kind: 'ics' | 'google';
  name: string;
  account: string | null;
  urlHint: string | null;
  status: 'pending' | 'ok' | 'error' | 'reauth';
  statusText: string;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  calendars: CalendarView[];
}

export interface CalendarSources {
  secretsReady: boolean;
  googleReady: boolean;
  redirectUri: string | null;
  sources: CalendarSourceView[];
}

/** Custom data source (HTTP/JSON or webhook), `apps/server/src/services/sources.ts`. */
export interface HttpSourceConfig {
  method: 'GET' | 'POST';
  url: string;
  query: { key: string; value: string }[];
  headers: { key: string; value: string }[];
  body: string;
  auth: { type: 'none' | 'bearer' | 'basic' | 'header' | 'query'; username: string; name: string };
  format: 'json' | 'xml' | 'text';
  intervalS: number;
  timeoutS: number;
}

export interface CustomSourceView {
  id: string;
  kind: 'http' | 'webhook';
  name: string;
  status: 'pending' | 'ok' | 'error';
  statusText: string;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
  http: HttpSourceConfig | null;
  secretSet: boolean;
  transform: string | null;
  hookPath: string | null;
  dataRev: number;
}

export interface SourceTemplate {
  id: string;
  name: string;
  description: string;
  hint: string;
  http: HttpSourceConfig;
  needsSecret: boolean;
  transform: string;
}

export interface SourceTestResult {
  ok: boolean;
  stage: 'fetch' | 'parse' | 'transform' | 'data' | null;
  httpStatus: number | null;
  headers: Record<string, string>;
  raw: unknown;
  rawTruncated: boolean;
  data: unknown;
  logs: string[];
  error: string | null;
  ms: number;
}

export interface ScriptRun {
  ok: boolean;
  result: unknown;
  logs: string[];
  error: string | null;
  ms: number;
}

export type SourceDraft = { name: string; transform: string | null } & ({ kind: 'http'; http: HttpSourceConfig; secret?: string | null } | { kind: 'webhook' });

export interface Me {
  user: { name: string; email: string; isAdmin: boolean };
  /** password = built-in login (can log out), proxy = reverse proxy, dev = DEV_AUTH_USER */
  authMode?: 'password' | 'proxy' | 'dev';
}

export interface DeviceInfo {
  id: string;
  name: string;
  mac: string;
  fw: string | null;
  lastSeenAt: string | null;
  nextWakeAt: string | null;
  shownEtag: string | null;
  shownAt: string | null;
  targetEtag: string;
  targetPage: { kind: 'message' | 'board' | 'page' | 'placeholder'; id?: string | null; name: string } | null;
  online: boolean;
  displayEta: DisplayEta;
  boardFirst: boolean;
  panelInit: 'seeed' | 'short';
  cleanOnRefresh: boolean;
  soundNew: string;
  quietStart: string;
  quietEnd: string;
  powerMode: 'auto' | 'always_online' | 'battery';
  syncIntervalS: number;
  minRefreshS: number;
  usb: boolean | null;
  telemetry: {
    battery_mv: number | null;
    battery_pct: number | null;
    temp_c: number | null;
    humidity: number | null;
    rssi: number | null;
  } | null;
}

/** "Up next" (GET /api/devices/:id/upcoming). */
export interface UpcomingItem {
  at: string;
  until: string | null;
  pageId: string | null;
  pageName: string;
  reason: 'playlist' | 'rule' | 'quiet' | 'board' | 'message' | 'manual';
}

export interface DisplayEta {
  immediate: boolean;
  at: string | null;
  text: string;
}

export interface BoardMessage {
  id: number;
  text: string;
  sender: string;
  title: string | null;
  created_at: string;
  shown_at: string | null;
  archived_at: string | null;
}

export type MessageStatus = 'sent' | 'waiting' | 'shown' | 'acked' | 'expired' | 'canceled';

export interface Message {
  id: string;
  kind: 'text' | 'image' | 'page';
  title: string;
  author: string;
  source: string;
  created_at: string;
  starts_at: string;
  ends_at: string | null;
  until_ack: boolean;
  beep: boolean;
  status: MessageStatus;
  shown_at: string | null;
  acked_at: string | null;
  canceled_at: string | null;
}

export type Color = 'black' | 'white' | 'yellow' | 'red' | 'blue' | 'green';
export type Template = 'plain' | 'important' | 'notice' | 'reminder';
export type Dither = 'floyd-steinberg' | 'atkinson' | 'jarvis' | 'bayer8' | 'none';

export interface Duration {
  duration_min?: number;
  until?: 'evening' | 'ack' | 'manual';
  starts_at?: string;
  beep?: boolean;
  sound?: string;
}

export interface TextSpec {
  text: string;
  template: Template;
  color: Color;
  background: Color;
  align: 'left' | 'center';
  size: 'auto' | number;
}

export interface ImageSpec {
  imageId: string;
  fit: 'cover' | 'contain';
  dither: Dither;
  caption?: string;
}

export type MessageInput = ({ kind: 'text' } & TextSpec & Duration) | ({ kind: 'image' } & ImageSpec & Duration) | ({ kind: 'page'; page: string } & Duration);

export interface QuickMessage {
  id: number;
  text: string;
  sortOrder: number;
}

export interface WebhookDelivery {
  id: string;
  event: string;
  createdAt: string;
  attempts: number;
  deliveredAt: string | null;
  failedAt: string | null;
  lastError: string | null;
  nextAt: string | null;
}

/** Admin settings changeable in the web; `*Default` = the server's env value. */
export interface GeneralSettings {
  voiceLanguage: string;
  voiceLanguageDefault: string;
  voiceLanguages: { code: string; name: string }[];
  /** MeteoAlarm feed name; '' = warnings off */
  warningsCountry: string;
  warningsCountryDefault: string;
  warningsCountries: string[];
}

export interface Settings {
  webhookUrl: string | null;
  webhookSigned: boolean;
  webhooks: WebhookDelivery[];
}

/** PNG preview from the server as an object URL (POST with a body). */
async function pngPost(path: string, body: unknown): Promise<string> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
  }
  return URL.createObjectURL(await res.blob());
}

async function upload(path: string, file: File): Promise<{ id: string; width: number; height: number }> {
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch(path, { method: 'POST', credentials: 'same-origin', body: fd });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
  return data as { id: string; width: number; height: number };
}

export interface PageSummary {
  id: string;
  name: string;
  sortOrder: number;
  publishedVersion: number;
  updatedAt: string;
  published: boolean;
  system: boolean;
  draftChanged: boolean;
}

export interface PageVersion {
  version: number;
  createdAt: string;
  createdBy: string | null;
}

export const api = {
  me: () => request<Me>('GET', '/api/me'),
  login: (password: string) => request<{ user: Me['user'] }>('POST', '/api/auth/login', { password }),
  logout: () => request<{ ok: true }>('POST', '/api/auth/logout', {}),
  devices: () => request<DeviceInfo[]>('GET', '/api/devices'),
  approvePairing: (code: string, name: string) => request<{ ok: true; mac: string }>('POST', '/api/pairings/approve', { code, name }),
  upcoming: (deviceId: string, hours = 12) => request<{ items: UpcomingItem[] }>('GET', `/api/devices/${deviceId}/upcoming?hours=${hours}`),
  showPage: (deviceId: string, pageId: string) => request<DeviceInfo>('POST', `/api/devices/${deviceId}/show`, { pageId }),
  updateDevice: (
    deviceId: string,
    patch: Partial<Pick<DeviceInfo, 'name' | 'powerMode' | 'syncIntervalS' | 'minRefreshS' | 'boardFirst' | 'panelInit' | 'cleanOnRefresh' | 'soundNew' | 'quietStart' | 'quietEnd'>>,
  ) =>
    request<DeviceInfo>('PATCH', `/api/devices/${deviceId}`, patch),
  pages: () => request<PageSummary[]>('GET', '/api/pages'),
  page: (id: string) => request<{ id: string; name: string; draft: unknown; published: unknown; publishedVersion: number; updatedAt: string }>('GET', `/api/pages/${encodeURIComponent(id)}`),
  savePage: (id: string, page: unknown) => request<{ ok: true; updatedAt: string }>('PUT', `/api/pages/${encodeURIComponent(id)}`, page),
  /** page list: publishes only a changed draft and shows the page right away */
  showPageNow: (id: string) => request<{ ok: true; version: number; published_now: boolean; shown_on: number; display_eta: DisplayEta }>('POST', `/api/pages/${encodeURIComponent(id)}/show`, {}),
  publishPage: (id: string, show = true) => request<{ ok: true; version: number; shown_on: number; display_eta: DisplayEta }>('POST', `/api/pages/${encodeURIComponent(id)}/publish`, { show }),
  pageVersions: (id: string) => request<PageVersion[]>('GET', `/api/pages/${encodeURIComponent(id)}/versions`),
  restorePage: (id: string, version: number) => request<{ ok: true; draft: unknown }>('POST', `/api/pages/${encodeURIComponent(id)}/restore`, { version }),
  createPage: (body: { name: string; orientation?: 'landscape' | 'portrait' } | Record<string, unknown>) => request<{ id: string; name: string }>('POST', '/api/pages', body),
  duplicatePage: (id: string, name?: string) => request<{ id: string; name: string }>('POST', `/api/pages/${encodeURIComponent(id)}/duplicate`, { name }),
  deletePage: (id: string) => request<{ ok: true }>('DELETE', `/api/pages/${encodeURIComponent(id)}`),
  patchPage: (id: string, patch: { name?: string; sortOrder?: number; unpublish?: true }) => request('PATCH', `/api/pages/${encodeURIComponent(id)}`, patch),
  imageFromUrl: (url: string) => request<{ id: string; width: number; height: number }>('POST', '/api/images/from-url', { url }),
  refresh: () => request<{ display_eta: DisplayEta }>('POST', '/api/refresh', {}),

  board: () => request<{ count: number; messages: BoardMessage[] }>('GET', '/api/board'),
  boardHistory: () => request<{ messages: (BoardMessage & { archived_by: string | null })[] }>('GET', '/api/board/history?limit=30'),
  boardAdd: (text: string, sound?: string) => request<{ message: BoardMessage; display_eta: DisplayEta }>('POST', '/api/board', { text, sound }),
  boardArchive: (id: number) => request('POST', `/api/board/${id}/archive`, {}),
  boardOnly: (id: number) => request('POST', `/api/board/${id}/only`, {}),
  boardClear: () => request<{ archived: number }>('POST', '/api/board/clear', {}),

  messages: () => request<{ messages: Message[] }>('GET', '/api/messages?limit=30'),
  sendMessage: (m: MessageInput) => request<{ message: Message; display_eta: DisplayEta }>('POST', '/api/messages', m),
  cancelMessage: (id: string) => request<{ message: Message }>('POST', `/api/messages/${id}/cancel`, {}),
  resendMessage: (id: string) => request<{ message: Message; display_eta: DisplayEta }>('POST', `/api/messages/${id}/resend`, {}),
  messagePreview: (m: ({ kind: 'text' } & TextSpec) | ({ kind: 'image' } & ImageSpec)) => pngPost('/api/messages/preview.png', m),
  uploadImage: (file: File) => upload('/api/images', file),

  quickMessages: () => request<QuickMessage[]>('GET', '/api/quick-messages'),
  addQuickMessage: (text: string) => request<QuickMessage>('POST', '/api/quick-messages', { text }),
  deleteQuickMessage: (id: number) => request('DELETE', `/api/quick-messages/${id}`),

  settings: () => request<Settings>('GET', '/api/settings'),
  saveSettings: (webhookUrl: string) => request<{ webhookUrl: string | null }>('PUT', '/api/settings', { webhookUrl }),
  testWebhook: () => request<{ ok: boolean; status: number | null; error: string | null }>('POST', '/api/settings/webhook-test', {}),
  generalSettings: () => request<GeneralSettings>('GET', '/api/settings/general'),
  saveGeneralSettings: (patch: { voiceLanguage?: string | null; warningsCountry?: string | null }) => request<GeneralSettings>('PUT', '/api/settings/general', patch),

  calendarSources: () => request<CalendarSources>('GET', '/api/calendar/sources'),
  addIcs: (body: { name: string; url: string; color?: string }) =>
    request<{ source: CalendarSourceView; sync: { ok: boolean; events: number; error: string | null } }>('POST', '/api/calendar/sources/ics', body),
  updateCalendarSource: (id: string, patch: { name?: string; url?: string; calendars?: { calendarId: string; enabled?: boolean; name?: string; color?: string }[] }) =>
    request<{ source: CalendarSourceView }>('PATCH', `/api/calendar/sources/${id}`, patch),
  deleteCalendarSource: (id: string) => request<{ ok: true }>('DELETE', `/api/calendar/sources/${id}`),
  syncCalendarSource: (id: string) => request<{ result: { ok: boolean; events?: number; error?: string | null }; source: CalendarSourceView }>('POST', `/api/calendar/sources/${id}/sync`, {}),
  calendars: () => request<{ calendars: { id: string; name: string; color: string; source: string }[] }>('GET', '/api/calendar/calendars'),

  customSources: () => request<{ secretsReady: boolean; sources: CustomSourceView[]; templates: SourceTemplate[] }>('GET', '/api/sources'),
  createSource: (body: SourceDraft) => request<{ source: CustomSourceView; token: string | null; sync: SourceTestResult | null }>('POST', '/api/sources', body),
  updateSource: (id: string, patch: { name?: string; http?: HttpSourceConfig; transform?: string | null; secret?: string | null }) =>
    request<{ source: CustomSourceView; sync: SourceTestResult | null }>('PATCH', `/api/sources/${id}`, patch),
  deleteSource: (id: string) => request<{ ok: true }>('DELETE', `/api/sources/${id}`),
  syncSource: (id: string) => request<{ result: SourceTestResult; source: CustomSourceView }>('POST', `/api/sources/${id}/sync`, {}),
  testSource: (body: { id?: string; kind?: 'http' | 'webhook'; http?: HttpSourceConfig; transform?: string | null; secret?: string | null; sample?: unknown }) =>
    request<{ result: SourceTestResult }>('POST', '/api/sources/test', body),
  sourcePayload: (id: string) => request<{ raw: unknown; data: unknown; at: string | null }>('GET', `/api/sources/${id}/payload`),
  sourceToken: (id: string) => request<{ token: string }>('GET', `/api/sources/${id}/token`),
  regenerateSourceToken: (id: string) => request<{ token: string }>('POST', `/api/sources/${id}/token`, {}),
  /** weather widget → elements bound to source `src` (editor "Split into elements") */
  explodeWeather: (element: unknown, src: string) => request<{ elements: unknown[] }>('POST', '/api/editor/explode-weather', { element, src }),
  sourceOptions: () => request<{ sources: { id: string; name: string; kind: 'http' | 'webhook'; status: 'pending' | 'ok' | 'error' }[] }>('GET', '/api/sources/options'),

  warningsRegions: () => request<{ regions: { code: string; name: string }[] }>('GET', '/api/warnings/regions'),

  // F6: My widgets and the page template gallery
  widgets: () => request<MyWidget[]>('GET', '/api/widgets'),
  saveWidget: (w: Omit<MyWidget, 'id' | 'createdBy' | 'createdAt' | 'updatedAt'>) => request<MyWidget>('POST', '/api/widgets', w),
  renameWidget: (id: string, name: string) => request<MyWidget>('PATCH', `/api/widgets/${id}`, { name }),
  deleteWidget: (id: string) => request<{ ok: true }>('DELETE', `/api/widgets/${id}`),
  pageTemplates: () => request<PageTemplateInfo[]>('GET', '/api/page-templates'),
  pageTemplate: (id: string) => request<PageTemplateInfo & { page: Record<string, unknown> }>('GET', `/api/page-templates/${encodeURIComponent(id)}`),
};

/** Saved selection of elements (moved to 0,0) together with the sources they refer to. */
export interface MyWidget {
  id: string;
  name: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  w: number;
  h: number;
  elements: unknown[];
  sources: Record<string, unknown>;
}

export interface PageTemplateInfo {
  id: string;
  name: string;
  description: string;
  needs: string[];
  orientation: 'landscape' | 'portrait';
  sources: string[];
}
