import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Hub } from '../services/hub.js';
import { voiceDto, type VoiceService } from '../services/voice.js';

/**
 * Voice notes on the web (SSO): list, playback, new transcript, delete. Like the board:
 * anyone signed in may do everything (recordings come from the family display, not private).
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const IdParam = z.object({ id: z.coerce.number().int().positive() });
const Limit = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
/** for a new transcript from the web we wait a bit longer (OpenAI takes ~5–15 s for a one-minute recording) */
const RETRANSCRIBE_WAIT_MS = 30_000;

export function voiceRoutes(app: FastifyInstance, hub: Hub, voice: VoiceService, auth: Guard) {
  const actor = (req: FastifyRequest) => req.user?.email ?? '?';

  app.get('/api/voice', { preHandler: auth }, async (req) => {
    const { limit } = Limit.parse(req.query);
    return { configured: voice.configured, model: voice.model, notes: voice.list(limit).map(voiceDto) };
  });

  /** Ogg Opus recording. Range for players (Safari does not play audio without it). */
  app.get('/api/voice/:id/audio.ogg', { preHandler: auth }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const data = voice.readAudio(id);
    if (!data) return reply.code(404).send({ error: 'Recording not found' });
    reply.header('Content-Type', 'audio/ogg').header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-store');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : data.length - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : data.length - 1;
      start = Math.max(0, start);
      end = Math.min(end, data.length - 1);
      if (start > end || start >= data.length) return reply.code(416).header('Content-Range', `bytes */${data.length}`).send();
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${data.length}`)
        .send(data.subarray(start, end + 1));
    }
    return reply.send(data);
  });

  app.post('/api/voice/:id/transcribe', { preHandler: auth }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const job = voice.retranscribe(id);
    if (!job) return reply.code(404).send({ error: 'Voice note not found' });
    hub.audit(actor(req), 'voice.transcribe', { id });
    const row = await voice.waitFor(id, RETRANSCRIBE_WAIT_MS);
    return row ? { note: voiceDto(row) } : reply.code(404).send({ error: 'Voice note not found' });
  });

  app.delete('/api/voice/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const row = voice.delete(id);
    if (!row) return reply.code(404).send({ error: 'Voice note not found' });
    hub.audit(actor(req), 'voice.delete', { id, device: row.deviceName, text: row.text?.slice(0, 200) ?? null });
    return { deleted: id };
  });
}
