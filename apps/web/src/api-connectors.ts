import { request } from './api';

/** Connector catalog and Garmin Connect (`/api/connectors`, admin only). */

export type ConnectorStatus = 'disconnected' | 'pending' | 'ok' | 'error' | 'reauth' | 'info';

export interface CatalogEntry {
  id: string;
  name: string;
  category: string;
  description: string;
  provides: string[];
  connectable: boolean;
  installed: boolean;
  status: ConnectorStatus;
  statusText: string;
  section: string;
}

export interface GarminActivity {
  id: number;
  name: string;
  type: string;
  start: string | null;
  distanceM: number | null;
  durationS: number | null;
  calories: number | null;
  avgHr: number | null;
  steps: number | null;
}

export interface GarminView {
  id: 'garmin';
  status: Exclude<ConnectorStatus, 'info'>;
  statusText: string;
  account: string | null;
  config: { personName: string; steps: boolean; kids: boolean; kidNames: Record<string, string> };
  personName: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  tokenExpiresAt: string | null;
  data: {
    date: string;
    steps: number | null;
    goal: number | null;
    activities: GarminActivity[];
    kids?: { id: string; name: string; steps: number | null; goal: number | null; connectId?: string | null }[];
    kidsError?: string | null;
    /** Garmin Jr.: last family fetch and the pause after a Cloudflare block */
    jr?: { familyId: number | null; familyAt: string | null; blockedUntil: string | null; blocks: number };
    updatedAt: string;
  } | null;
}

export type GarminLogin = { status: 'ok'; connector: GarminView } | { status: 'mfa'; loginId: string; method: string };

export const connectorsApi = {
  catalog: () => request<{ categories: Record<string, string>; connectors: CatalogEntry[] }>('GET', '/api/connectors'),
  garmin: () => request<GarminView>('GET', '/api/connectors/garmin'),
  garminLogin: (email: string, password: string) => request<GarminLogin>('POST', '/api/connectors/garmin/login', { email, password }),
  garminMfa: (loginId: string, code: string) => request<{ status: 'ok'; connector: GarminView }>('POST', '/api/connectors/garmin/mfa', { loginId, code }),
  garminTokens: (json: string) => request<{ status: 'ok'; connector: GarminView }>('POST', '/api/connectors/garmin/tokens', { json }),
  garminSync: () => request<GarminView>('POST', '/api/connectors/garmin/sync'),
  garminConfig: (patch: Partial<GarminView['config']>) => request<GarminView>('PATCH', '/api/connectors/garmin', patch),
  garminDisconnect: () => request<{ ok: true }>('DELETE', '/api/connectors/garmin'),
  garminDiagnose: () => request<{ steps: { step: string; ok: boolean; detail: string }[] }>('POST', '/api/connectors/garmin/diagnose'),
};
