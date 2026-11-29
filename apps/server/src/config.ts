import { z } from 'zod';

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

/** empty value in .env (`KEY=`) = not set */
const optional = (schema: z.ZodString) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const Env = z.object({
  NODE_ENV: z.enum(['production', 'development', 'test']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  DATA_DIR: z.string().default('./data'),
  TZ_DISPLAY: z.string().default('Europe/Berlin'),

  /** Public URL of the web app (CSRF origin check, Secure cookie when https, OAuth redirect). */
  SERVICE_URL: z.string().default('http://localhost:3000'),
  ALLOWED_ORIGINS: z.string().optional(),

  /**
   * Web login: `password` (built-in, ADMIN_PASSWORD / MEMBER_PASSWORD) or `proxy` (a reverse
   * proxy with forward auth sets AUTH_PROXY_USER_HEADER; the server must be reachable only
   * through that proxy).
   */
  AUTH_MODE: z.enum(['password', 'proxy']).default('password'),
  /** password mode: full access (required in production) */
  ADMIN_PASSWORD: optional(z.string()),
  /** password mode: household member without admin rights (optional) */
  MEMBER_PASSWORD: optional(z.string()),
  /** proxy mode: header with the authenticated user name */
  AUTH_PROXY_USER_HEADER: optional(z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'AUTH_PROXY_USER_HEADER must be an HTTP header name')),
  /** proxy mode: comma-separated user names with admin rights (empty = every user is admin) */
  AUTH_PROXY_ADMINS: z.string().optional(),

  /**
   * Development only: "name|email|admin" logs everyone in as this user. Ignored in production.
   */
  DEV_AUTH_USER: z.string().optional(),
  /** Development only: Bearer token accepted by the ext API (read+write). Ignored in production. */
  DEV_EXT_TOKEN: z.string().optional(),

  /** ext API tokens for machines (Hermes agent etc.): `name:token,name2:token2`, each read+write */
  EXT_API_TOKENS: z.string().optional(),
  /** webhook signature X-Eink-Signature and X-Webhook-Signature-V2 */
  WEBHOOK_SECRET: z.string().optional(),
  /** default webhook URL (can be changed in the web settings) */
  WEBHOOK_URL: z.string().optional(),

  /** F3: secrets vault key (AES-256-GCM), 32 B hex: openssl rand -hex 32 */
  SECRETS_KEY: optional(z.string().regex(/^[0-9a-fA-F]{64}$/, 'SECRETS_KEY must be 64 hex characters (openssl rand -hex 32)')),
  /** F3: Google Calendar OAuth client of type "Web application" (docs/GOOGLE-CALENDAR.md) */
  GOOGLE_CLIENT_ID: optional(z.string()),
  GOOGLE_CLIENT_SECRET: optional(z.string()),
  /** default <SERVICE_URL>/api/connectors/google/callback */
  GOOGLE_REDIRECT_URI: optional(z.string().url()),

  /** voice notes: transcription via OpenAI (key from platform.openai.com); without it they are only stored */
  OPENAI_API_KEY: optional(z.string()),
  /** speech-to-text model (OpenAI /v1/audio/transcriptions) */
  STT_MODEL: optional(z.string().max(80)),
  /** speech-to-text language (ISO 639-1, e.g. `en`, `de`, `sk`) */
  VOICE_LANGUAGE: z.string().regex(/^[a-z]{2}$/, 'VOICE_LANGUAGE must be an ISO 639-1 code, e.g. en').default('en'),
  /** MeteoAlarm country feed for weather warnings (`feeds-<country>`, e.g. `united-kingdom`, `germany`) */
  /** empty = off (MeteoAlarm covers Europe only); can be changed in the web (Data sources → Weather) */
  WARNINGS_COUNTRY: z.string().regex(/^([a-z-]{2,40})?$/, 'WARNINGS_COUNTRY must be a MeteoAlarm feed name, e.g. germany, or empty').default(''),

  GIT_COMMIT: z.string().default('dev'),
  BUILD_DATE: z.string().default(''),
});

export type AuthConfig =
  | { mode: 'password'; adminPassword: string | null; memberPassword: string | null; cookieSecure: boolean }
  | { mode: 'proxy'; userHeader: string; admins: string[]; cookieSecure: boolean };

/** Minimum length of an EXT_API_TOKENS token (generate with `openssl rand -hex 32`). */
const EXT_TOKEN_MIN = 16;

function parseExtTokens(v: string | undefined): { name: string; token: string }[] {
  const out: { name: string; token: string }[] = [];
  for (const item of (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = item.indexOf(':');
    const name = i > 0 ? item.slice(0, i).trim() : '';
    const token = i > 0 ? item.slice(i + 1).trim() : '';
    if (!/^[\w.-]{1,64}$/.test(name)) throw new Error(`EXT_API_TOKENS: invalid entry "${item.slice(0, 20)}…", expected name:token`);
    if (token.length < EXT_TOKEN_MIN) throw new Error(`EXT_API_TOKENS: token "${name}" is shorter than ${EXT_TOKEN_MIN} characters (openssl rand -hex 32)`);
    if (out.some((t) => t.name === name)) throw new Error(`EXT_API_TOKENS: duplicate name "${name}"`);
    out.push({ name, token });
  }
  return out;
}

export interface Config {
  env: 'production' | 'development' | 'test';
  host: string;
  port: number;
  dataDir: string;
  tz: string;
  serviceUrl: string;
  allowedOrigins: string[];
  auth: AuthConfig;
  devAuthUser: { name: string; email: string; isAdmin: boolean } | null;
  devExtToken: string | null;
  /** ext API tokens (`EXT_API_TOKENS`); each has read and write access */
  extTokens: { name: string; token: string }[];
  webhookSecret: string | null;
  webhookUrl: string | null;
  /** 64 hex characters or null (secrets vault unavailable) */
  secretsKey: string | null;
  google: { clientId: string; clientSecret: string; redirectUri: string } | null;
  /** OpenAI API key for voice note transcription (null = store only) */
  openaiApiKey: string | null;
  sttModel: string;
  /** speech-to-text language (`VOICE_LANGUAGE`) */
  voiceLanguage: string;
  /** MeteoAlarm country feed (`WARNINGS_COUNTRY`) */
  warningsCountry: string;
  version: string;
  commit: string;
  buildDate: string;
}

const DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:8310'];
/** outside production any local port is allowed (Vite picks another one when the port is taken) */
export const DEV_ORIGIN_PATTERN = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = Env.parse(env);
  const prod = e.NODE_ENV === 'production';
  const configured = list(e.ALLOWED_ORIGINS);
  const base = configured.length ? configured : [e.SERVICE_URL];
  let devAuthUser: Config['devAuthUser'] = null;
  if (!prod && e.DEV_AUTH_USER) {
    const [name = 'Developer', email = 'dev@localhost', admin = ''] = e.DEV_AUTH_USER.split('|');
    devAuthUser = { name, email, isAdmin: admin === 'admin' };
  }
  const cookieSecure = e.SERVICE_URL.startsWith('https://');
  const auth: AuthConfig =
    e.AUTH_MODE === 'proxy'
      ? { mode: 'proxy', userHeader: (e.AUTH_PROXY_USER_HEADER ?? 'Remote-User').toLowerCase(), admins: (e.AUTH_PROXY_ADMINS ?? '').split(',').map((s) => s.trim()).filter(Boolean), cookieSecure }
      : { mode: 'password', adminPassword: e.ADMIN_PASSWORD ?? null, memberPassword: e.MEMBER_PASSWORD ?? null, cookieSecure };
  // refuse to start in production without a way to log in as admin
  if (prod && auth.mode === 'password' && !auth.adminPassword) throw new Error('ADMIN_PASSWORD is required in production (AUTH_MODE=password)');
  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    dataDir: e.DATA_DIR,
    tz: e.TZ_DISPLAY,
    serviceUrl: e.SERVICE_URL,
    allowedOrigins: prod ? base : [...base, ...DEV_ORIGINS],
    auth,
    devAuthUser,
    devExtToken: !prod && e.DEV_EXT_TOKEN ? e.DEV_EXT_TOKEN : null,
    extTokens: parseExtTokens(e.EXT_API_TOKENS),
    webhookSecret: e.WEBHOOK_SECRET || null,
    webhookUrl: e.WEBHOOK_URL || null,
    secretsKey: e.SECRETS_KEY ?? null,
    google:
      e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET
        ? {
            clientId: e.GOOGLE_CLIENT_ID,
            clientSecret: e.GOOGLE_CLIENT_SECRET,
            redirectUri: e.GOOGLE_REDIRECT_URI ?? `${e.SERVICE_URL.replace(/\/+$/, '')}/api/connectors/google/callback`,
          }
        : null,
    openaiApiKey: e.OPENAI_API_KEY?.trim() || null,
    sttModel: e.STT_MODEL?.trim() || 'gpt-4o-transcribe',
    voiceLanguage: e.VOICE_LANGUAGE,
    warningsCountry: e.WARNINGS_COUNTRY,
    version: process.env.npm_package_version ?? '0.1.0',
    commit: e.GIT_COMMIT,
    buildDate: e.BUILD_DATE,
  };
}
