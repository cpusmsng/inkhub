import { personKey } from '../hub.js';
import type { ConnectorStatus, GarminConnector } from './garmin.js';

/**
 * Connector catalog (Data sources → Connectors). Each entry says what the service provides, what
 * state it is in and where to go in the web (`section` = `#sources/<section>`). Garmin is the first
 * connector with its own connection through this framework; Google Calendar, Weather and Hermes are
 * existing integrations, the catalog only shows them (their own service provides the status).
 */

export type CatalogStatus = ConnectorStatus | 'info';
export type CatalogCategory = 'health' | 'calendar' | 'weather' | 'household' | 'integrations' | 'custom';

export interface CatalogEntry {
  id: string;
  name: string;
  category: CatalogCategory;
  description: string;
  /** what the connector provides (widgets, binding sources) */
  provides: string[];
  /** true = connects through the connector framework (dialog in the catalog) */
  connectable: boolean;
  installed: boolean;
  status: CatalogStatus;
  statusText: string;
  /** web section with the status and settings */
  section: string;
}

export const CATEGORY_LABEL: Record<CatalogCategory, string> = {
  health: 'Health and fitness',
  calendar: 'Calendars',
  weather: 'Weather',
  household: 'Household',
  integrations: 'Integrations',
  custom: 'Custom data',
};

export interface BuiltinStatus {
  calendar: { accounts: number; error: string | null };
  hermes: { url: string | null; failing: boolean };
  custom: { count: number; errors: number };
  savings: { kids: number };
}

export class ConnectorRegistry {
  constructor(
    readonly garmin: GarminConnector,
    private readonly builtin: () => BuiltinStatus,
  ) {}

  catalog(): CatalogEntry[] {
    const b = this.builtin();
    const g = this.garmin.view();
    const st = (ok: boolean, err: string | null, text: string, empty: string): Pick<CatalogEntry, 'status' | 'statusText' | 'installed'> =>
      err ? { status: 'error', statusText: err, installed: true } : ok ? { status: 'ok', statusText: text, installed: true } : { status: 'disconnected', statusText: empty, installed: false };
    return [
      {
        id: 'garmin',
        name: 'Garmin Connect',
        category: 'health',
        description: "Today's steps (also kids' from Garmin Jr.) for the Steps widget and recent activities (running, cycling, …) for bindings on pages.",
        provides: ['Steps widget', 'Garmin source (activities)'],
        connectable: true,
        installed: g.status !== 'disconnected',
        status: g.status,
        statusText: g.status === 'error' && g.lastError ? g.lastError : g.status === 'disconnected' ? 'not connected' : g.account ? `${g.account} · ${g.statusText}` : g.statusText,
        section: 'garmin',
      },
      {
        id: 'google-calendar',
        name: 'Google Calendar and ICS',
        category: 'calendar',
        description: 'Events from Google calendars (also shared ones) and from ICS links for the Calendar widget.',
        provides: ['Calendar widget', 'Calendar source'],
        connectable: false,
        ...st(b.calendar.accounts > 0, b.calendar.error, `${b.calendar.accounts} ${b.calendar.accounts === 1 ? 'account' : 'accounts'}`, 'not connected'),
        section: 'calendars',
      },
      {
        id: 'weather',
        name: 'Weather and warnings',
        category: 'weather',
        description: 'Open-Meteo (forecast, air quality, pollen) and MeteoAlarm weather warnings. Nothing to connect.',
        provides: ['Weather widget', 'Warnings widget', 'Weather source'],
        connectable: false,
        installed: true,
        status: 'info',
        statusText: 'built in',
        section: 'weather',
      },
      {
        id: 'savings',
        name: "Kids' savings",
        category: 'household',
        description: 'Kids hand you their money, you record it, and the display shows their piggy bank, goal, level, streak and badges.',
        provides: ['Savings widget', 'Savings source', 'board announcements'],
        connectable: false,
        ...st(b.savings.kids > 0, null, `${b.savings.kids} ${b.savings.kids === 1 ? 'kid' : 'kids'}`, 'no kids yet'),
        section: 'savings',
      },
      {
        id: 'hermes',
        name: 'Hermes',
        category: 'integrations',
        description: 'AI agent: messages and images to the display via the ext API, display events as webhooks.',
        provides: ['ext API', 'webhooks'],
        connectable: false,
        ...st(!!b.hermes.url, b.hermes.failing ? 'the last webhook failed' : null, 'webhooks set up', 'webhook URL is not set'),
        section: 'hermes',
      },
      {
        id: 'custom',
        name: 'HTTP / JSON / webhook',
        category: 'custom',
        description: 'A custom source from any API or an incoming webhook, with a script to transform the data.',
        provides: ['Custom source'],
        connectable: false,
        ...st(b.custom.count > 0, b.custom.errors ? `${b.custom.errors} failing` : null, `${b.custom.count} ${b.custom.count === 1 ? 'source' : 'sources'}`, 'none'),
        section: 'custom',
      },
    ];
  }

  /** People in the Steps widget provided by the connector (the ext API ignores them from Hermes). */
  ownedStepNames(): Set<string> {
    return new Set(this.garmin.stepNames().map(personKey));
  }
}
