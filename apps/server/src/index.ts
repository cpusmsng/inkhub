import { join } from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';

const config = loadConfig();
const db = openDb(join(config.dataDir, 'inkhub.db'));
const { app, monitor, calendar, sources, voice, garmin, savings } = await buildApp({ config, db });
monitor.start();
calendar.start();
sources.start();
garmin.start();
savings.start();
// voice notes: transcriptions interrupted by a restart (and, with a new key, those waiting for one)
void voice.resume();
if (!voice.configured) app.log.warn('OPENAI_API_KEY is not set: voice notes are saved without a transcript');

app.log.info({ version: config.version, commit: config.commit, built: config.buildDate, env: config.env }, 'inkhub server starting');
if (config.devAuthUser) app.log.warn({ user: config.devAuthUser }, 'DEV_AUTH_USER: login is disabled (development only)');
else if (config.auth.mode === 'password' && !config.auth.adminPassword) app.log.warn('ADMIN_PASSWORD is not set: nobody can log in to the web app');
else if (config.auth.mode === 'proxy') app.log.info({ header: config.auth.userHeader }, 'AUTH_MODE=proxy: trusting the forward-auth header, keep the server reachable only through the proxy');
if (!config.extTokens.length && !config.devExtToken) app.log.info('EXT_API_TOKENS is not set: the ext API is disabled');

const shutdown = async () => {
  monitor.stop();
  calendar.stop();
  sources.stop();
  garmin.stop();
  savings.stop();
  await app.close();
  db.$client.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: config.host, port: config.port });
