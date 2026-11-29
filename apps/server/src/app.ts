import cookie from '@fastify/cookie';
import { AppSettings } from './services/app-settings.js';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { sameOriginGuard } from './auth/origin.js';
import { ExtTokenValidator } from './auth/ext-token.js';
import { Auth, requireAdmin, requireAuth, SESSION_COOKIE, SessionStore } from './auth/session.js';
import type { FetchFn } from './fetch-fn.js';
import { DEV_ORIGIN_PATTERN, type Config } from './config.js';
import type { Db } from './db/index.js';
import { apiRoutes } from './routes/api.js';
import { deviceRoutes } from './routes/device.js';
import { extRoutes } from './routes/ext.js';
import { calendarRoutes } from './routes/calendar.js';
import { connectorRoutes } from './routes/connectors.js';
import { savingsRoutes } from './routes/savings.js';
import { SavingsService } from './services/savings.js';
import { Page } from '@inkhub/protocol';
import { ConnectorRegistry } from './services/connectors/index.js';
import { GarminConnector } from './services/connectors/garmin.js';
import { warningsRoutes } from './routes/warnings.js';
import { webRoutes } from './routes/web.js';
import { widgetRoutes } from './routes/widgets.js';
import { loadPageTemplates } from './services/page-templates.js';
import { fleetRoutes } from './routes/fleet.js';
import { FirmwareService } from './services/firmware.js';
import { BoardService } from './services/board.js';
import { DisplayService, type Clock } from './services/display.js';
import { Hub } from './services/hub.js';
import { ImageStore } from './services/images.js';
import { MessageService } from './services/messages.js';
import { DeviceMonitor } from './services/monitor.js';
import { WebhookService } from './services/webhooks.js';
import { loadIcons } from './services/icons.js';
import { KvStore } from './services/kv.js';
import { CalendarService } from './services/calendar.js';
import { WarningsService } from './services/warnings.js';
import { OpenMeteoProvider, WeatherService, type WeatherProvider } from './services/weather.js';
import { sourcesRoutes } from './routes/sources.js';
import type { LookupFn } from './services/calendar.js';
import { PageScriptRunner } from './services/page-script.js';
import { Sandbox } from './services/sandbox.js';
import { CustomSourceService } from './services/sources.js';
import { VoiceService, type VoiceCommandHandler } from './services/voice.js';
import { voiceRoutes } from './routes/voice.js';
import { BatteryService } from './services/battery.js';
import { batteryRoutes } from './routes/battery.js';

export interface AppDeps {
  config: Config;
  /** fake weather provider in tests */
  weatherProvider?: WeatherProvider;
  db: Db;
  fetchFn?: FetchFn;
  now?: Clock;
  logger?: boolean;
  /** fake DNS in tests (link-local check for custom sources) */
  lookup?: LookupFn;
  /** in tests no waiting between transcription attempts */
  sleep?: (ms: number) => Promise<void>;
  /** voice commands over the transcript, see VoiceCommandHandler */
  voiceCommands?: VoiceCommandHandler[];
}

export interface App {
  app: FastifyInstance;
  display: DisplayService;
  hub: Hub;
  monitor: DeviceMonitor;
  calendar: CalendarService;
  sources: CustomSourceService;
  voice: VoiceService;
  garmin: GarminConnector;
  savings: SavingsService;
  warnings: WarningsService;
  settings: AppSettings;
  auth: Auth;
}

export async function buildApp({ config, db, fetchFn, now = () => new Date(), logger = true, weatherProvider, lookup, sleep, voiceCommands }: AppDeps): Promise<App> {
  const app = Fastify({
    logger: logger
      ? {
          level: config.env === 'production' ? 'info' : 'debug',
          // a webhook token in `?token=` must not end up in the log
          serializers: { req: (req) => ({ method: req.method, url: req.url.replace(/([?&]token=)[^&]*/gi, '$1***'), host: req.host, remoteAddress: req.ip }) },
        }
      : false,
    // behind nginx: only one hop is trusted (nginx rewrites X-Forwarded-For to $remote_addr);
    // `true` would take the leftmost, client-spoofable value and bypass the per-IP limits
    trustProxy: (_addr: string, hop: number) => hop === 0,
    bodyLimit: 256 * 1024,
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1 } });

  const authn = new Auth(config, new SessionStore(db, now));
  const images = new ImageStore(db, config.dataDir, now, fetchFn, lookup);
  const weather = new WeatherService(weatherProvider ?? new OpenMeteoProvider(fetchFn ?? fetch), fetchFn ?? fetch, config.tz, now);
  const icons = await loadIcons();
  const pushKv = new KvStore(db, now);
  // admin settings from the web (env values are the defaults)
  const appSettings = new AppSettings(db, now, { voiceLanguage: config.voiceLanguage, warningsCountry: config.warningsCountry });
  const warnings = new WarningsService(fetchFn ?? fetch, now, { country: () => appSettings.warningsCountry() });
  // calendar: ICS and Google, background sync (start() in index.ts), the renderer reads the cache
  const calendar = new CalendarService(db, fetchFn ?? fetch, config, now);
  // custom sources (HTTP/webhook) and scripts in the QuickJS sandbox
  const sandbox = await Sandbox.load();
  const sources = new CustomSourceService(db, fetchFn ?? fetch, sandbox, config, now, { lookup });
  const pageScripts = new PageScriptRunner(sandbox, config.tz, now);
  let garminRef: GarminConnector | null = null;
  let savingsRef: SavingsService | null = null;
  const display = new DisplayService(db, now, {
    timeZone: config.tz,
    images,
    weather,
    icons,
    // weather warnings: the renderer reads synchronously from the cache, downloaded in the background (10 min)
    warnings: () => {
      warnings.ensure();
      return warnings.data();
    },
    warningsKey: () => warnings.cacheKey(),
    calendar: () => calendar.data(),
    calendarKey: () => calendar.dataKey(),
    custom: (id) => sources.data(id),
    // the connector is created together with the hub (it writes steps); the renderer calls it later
    garmin: () => garminRef?.data() ?? null,
    garminKidName: (k) => garminRef?.kidName(k) ?? k.name,
    savings: () => savingsRef?.data() ?? null,
    pageScript: (page, vars) => pageScripts.apply(page, vars),
    push: (key) => {
      const row = pushKv.get(`push:${key}`);
      try {
        return row ? JSON.parse(row.value) : null;
      } catch {
        return null;
      }
    },
  });
  weather.onUpdate = () => display.touch('pages');
  warnings.onUpdate = () => display.touch('pages');
  calendar.onUpdate = () => display.touch('pages');
  sources.onUpdate = () => display.touch('pages');
  const webhooks = new WebhookService(db, now, config.webhookSecret, config.webhookUrl, fetchFn, config.tz);
  // hub is set below; the service hooks call it only when data changes
  let hub!: Hub;
  const board = new BoardService(db, now, { changed: () => display.touch('board'), archived: (items, by) => hub.emitAck(items, by) });
  const messages = new MessageService(db, now, config.tz, { changed: () => display.touch('messages') });
  display.attach(board, messages);
  hub = new Hub(db, now, display, board, messages, images, webhooks);
  display.onAck = (device) => hub.ackFromButton(device);
  // F5: OTA, custom button webhook, instant refresh/sound test via long-poll
  const firmware = new FirmwareService(db, config.dataDir, now);
  display.otaOffer = (device) => firmware.offer(device);
  display.pendingKick = (id) => hub.hasPendingKick(id);
  display.onButtonWebhook = (device, key, press, tag) => webhooks.emit('eink.button', { device: { id: device.id, name: device.name }, key, press, tag });
  const monitor = new DeviceMonitor(db, now, display, webhooks);
  // battery and restarts (firmware 0.3.1): reset events, analysis, webhook device.battery_warning
  const battery = new BatteryService(db, now, webhooks);
  // voice notes: transcription via OpenAI, the result as a note on the board (sender "Voice")
  const voice = new VoiceService(db, config.dataDir, now, {
    apiKey: config.openaiApiKey,
    model: config.sttModel,
    language: () => appSettings.voiceLanguage(),
    fetchFn: fetchFn ?? fetch,
    sleep,
    // voice commands: savings ("savings, add 5 euros for Ben"), then any others from tests
    commands: [(text, note) => savingsRef?.voiceCommand(text, note.device_name) ?? false, ...(voiceCommands ?? [])],
    log: (msg, detail) => app.log.warn(detail ?? {}, msg),
    board: {
      add: (text, note) => {
        const id = hub.boardAdd({ text, sender: 'Voice' }, { name: 'Voice', audit: `device:${note.deviceName}`, source: 'voice' }).message.id;
        // after a voice note the display it came from switches to the board
        display.focusBoard(note.deviceId ?? null);
        return id;
      },
      update: (id, text) => !!board.updateText(id, text),
    },
  });
  // connectors (Data sources → Connectors): Garmin Connect, tokens in the calendar vault
  const garmin: GarminConnector = new GarminConnector({
    db,
    secrets: calendar.secrets,
    fetchFn: fetchFn ?? fetch,
    timeZone: config.tz,
    now,
    sleep,
    setSteps: (people, opts) => hub.setSteps(people, opts),
    onUpdate: () => display.touch('pages'),
    onReauth: () => webhooks.emit('connector.reauth', { connector: 'garmin', text: 'Garmin Connect: you need to log in again (Data sources → Connectors)' }),
  });
  const connectors = new ConnectorRegistry(garmin, () => {
    const cal = calendar.sources();
    const calErr = cal.find((x) => x.status === 'error' || x.status === 'reauth');
    const custom = sources.list();
    const last = webhooks.recent(1)[0];
    return {
      calendar: { accounts: cal.length, error: calErr ? `${calErr.name}: ${calErr.statusText}` : null },
      hermes: { url: webhooks.url(), failing: !!last?.failedAt && !last.deliveredAt },
      custom: { count: custom.length, errors: custom.filter((x) => x.status === 'error').length },
      savings: { kids: savingsRef?.data().kids.length ?? 0 },
    };
  });
  hub.stepsOwnedBy = () => connectors.ownedStepNames();
  garminRef = garmin;
  // kids savings: announcements on the board and, after a deposit, the savings page on the display
  const savingsActor = { name: 'Savings', audit: 'savings', source: 'web' as const };
  const savings = new SavingsService(db, now, {
    timeZone: config.tz,
    onChange: () => display.touch('pages'),
    announce: (text) => void hub.boardAdd({ text, sender: 'Savings' }, savingsActor),
    showPage: (minutes) => {
      const row = display.publishedPages().find((p) => {
        try {
          return Page.parse(JSON.parse(p.published ?? p.draft)).elements.some((e) => e.type === 'savings' && !e.hidden);
        } catch {
          return false;
        }
      });
      if (row) hub.showPage(row.id, { duration_min: minutes }, savingsActor);
      return !!row;
    },
  });
  savingsRef = savings;
  display.seedIfEmpty();

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'Invalid data', issues: err.issues.slice(0, 10) });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    const message = err instanceof Error ? err.message : String(err);
    return reply.code(status).send({ error: status >= 500 ? 'Server error' : message });
  });

  // CSRF for everything that carries the session cookie (the device and ext APIs do not); the webhook
  // `/api/hook/*` does not use the cookie (it checks a token), the sender may send any Origin
  const csrf = sameOriginGuard(
    config.allowedOrigins,
    config.env === 'production' ? null : DEV_ORIGIN_PATTERN,
    (req) => authn.hasCredentials(req),
    (req) => req.url.startsWith('/api/auth/'),
  );
  app.addHook('preHandler', async (req, reply) => (req.url.startsWith('/api/hook/') ? undefined : csrf(req, reply)));

  // ── public ─────────────────────────────────────────────────────────────────
  app.get('/api/health', async () => ({ status: 'ok', version: config.version, commit: config.commit }));
  app.get('/health', async (_req, reply) => reply.type('text/plain').send('OK'));

  // ── web login (AUTH_MODE=password); in proxy mode the reverse proxy logs users in ──
  app.post('/api/auth/login', async (req, reply) => {
    const password = (req.body as { password?: unknown } | undefined)?.password;
    const r = authn.login(password, req.ip);
    if (!r.ok) {
      if (r.status === 401) req.log.warn({ ip: req.ip }, 'login failed');
      return reply.code(r.status).send({ error: r.error });
    }
    authn.logout(req);
    reply.setCookie(SESSION_COOKIE, r.token, authn.cookieOptions());
    return { user: r.user };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    authn.logout(req);
    const { maxAge: _maxAge, ...opts } = authn.cookieOptions();
    reply.clearCookie(SESSION_COOKIE, opts);
    return { ok: true, authMode: authn.mode };
  });

  const auth = requireAuth(authn);
  const admin = requireAdmin(authn);
  /** the logged-in user; `authMode` tells the web whether it can log out (password) */
  app.get('/api/me', { preHandler: auth }, async (req) => ({ user: req.user, authMode: config.devAuthUser ? 'dev' : authn.mode }));
  deviceRoutes(app, db, display, hub, monitor, now, firmware, voice, battery);
  apiRoutes(app, db, display, hub, auth, admin, now);
  webRoutes(app, db, hub, auth, admin, weather, appSettings, warnings);
  extRoutes(app, db, hub, new ExtTokenValidator(config), now, savings);
  warningsRoutes(app, warnings, auth);
  calendarRoutes(app, db, calendar, auth, admin, config);
  sourcesRoutes(app, sources, auth, admin);
  // F6: My widgets and the page template gallery
  widgetRoutes(app, db, hub, auth, now, loadPageTemplates());
  fleetRoutes(app, db, display, hub, firmware, auth, admin, now);
  voiceRoutes(app, hub, voice, auth);
  batteryRoutes(app, battery, display, auth, now);
  savingsRoutes(app, savings, auth, admin, (req, action, detail) => hub.audit({ name: req.user?.name || req.user?.email || 'web', audit: req.user?.email ?? '?', source: 'web' }, action, detail));
  connectorRoutes(app, connectors, admin, (req, action, detail) => hub.audit({ name: req.user?.name || req.user?.email || 'web', audit: req.user?.email ?? '?', source: 'web' }, action, detail));

  return { app, display, hub, monitor, calendar, sources, voice, garmin, savings, warnings, settings: appSettings, auth: authn };
}
