/** Voice notes API client (`apps/server/src/routes/voice.ts`). */
import { request } from './api';

export type VoiceStatus = 'pending' | 'done' | 'error' | 'no_key';

export interface VoiceNote {
  id: number;
  device_id: string | null;
  device_name: string;
  created_at: string;
  duration_ms: number;
  bytes: number;
  status: VoiceStatus;
  text: string | null;
  error: string | null;
  attempts: number;
  model: string | null;
  transcribed_at: string | null;
  board_message_id: number | null;
  audio_url: string;
}

export interface VoiceList {
  configured: boolean;
  model: string;
  notes: VoiceNote[];
}

export const voiceApi = {
  list: () => request<VoiceList>('GET', '/api/voice?limit=50'),
  transcribe: (id: number) => request<{ note: VoiceNote }>('POST', `/api/voice/${id}/transcribe`, {}),
  remove: (id: number) => request<{ deleted: number }>('DELETE', `/api/voice/${id}`),
};

/** "0:07", "1:00" */
export const fmtDuration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
