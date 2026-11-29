import { buildApp, type App, type AppDeps } from '../app.js';
import type { Role } from '../auth/session.js';

/**
 * Test helpers for the built-in login: fixed session tokens so tests can send
 * `cookie: session=admin-session` (admin) or `session=user-session` (member).
 */
export const TEST_SESSIONS: Record<string, Role> = { 'admin-session': 'admin', 'user-session': 'member' };

export function seedSessions(app: App, sessions: Record<string, Role> = TEST_SESSIONS): void {
  for (const [token, role] of Object.entries(sessions)) {
    try {
      app.auth.sessions.create(role, token);
    } catch {
      // same database reused by several apps in one test: the session already exists
    }
  }
}

/** buildApp + the test sessions above. */
export async function buildTestApp(deps: AppDeps, sessions: Record<string, Role> = TEST_SESSIONS): Promise<App> {
  const app = await buildApp(deps);
  seedSessions(app, sessions);
  return app;
}
