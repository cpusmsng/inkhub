import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PaletteColor } from '@inkhub/protocol';
import { z } from 'zod';
import { BADGE_KINDS, badgeText, DEFAULT_BADGES, DEFAULT_LEVELS, SavingsError, TX_KINDS, type SavingsService } from '../services/savings.js';

/**
 * Kids' savings. Anyone signed in (parents) can read and record transactions; kids and settings
 * (interest, announcements) are changed by the admin. The ext API for Hermes is in `ext.ts` (`/savings`).
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const KidId = z.object({ id: z.string().regex(/^kid_[0-9a-f]{12}$/) });
const Cents = z.number().int().positive().max(1_000_000);
const NewKid = z.object({ name: z.string().trim().min(1).max(20), color: PaletteColor.optional() });
const PatchKid = z.object({
  name: z.string().trim().min(1).max(20).optional(),
  color: PaletteColor.optional(),
  goalName: z.string().trim().max(40).nullable().optional(),
  goalCents: Cents.nullable().optional(),
  sort: z.number().int().min(0).max(20).optional(),
});
const NewTx = z.object({ kidId: z.string(), kind: z.enum(TX_KINDS as [string, ...string[]]), amountCents: Cents, note: z.string().trim().max(80).nullable().optional() });
const LevelBody = z.object({ atCents: z.number().int().min(0).max(100_000_000), name: z.string().trim().min(1).max(24) });
const BadgeBody = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,32}$/),
  name: z.string().trim().min(1).max(30),
  kind: z.enum(Object.keys(BADGE_KINDS) as [keyof typeof BADGE_KINDS, ...(keyof typeof BADGE_KINDS)[]]),
  value: z.number().int().min(1).max(100_000_000),
  enabled: z.boolean().default(true),
});
const Config = z.object({
  interestPct: z.number().min(0).max(10).optional(),
  announce: z.boolean().optional(),
  showMinutes: z.number().int().min(0).max(60).optional(),
  voiceEnabled: z.boolean().optional(),
  voiceHotword: z.string().trim().min(2).max(30).optional(),
  levels: z.array(LevelBody).min(2, 'At least 2 levels').max(15).optional(),
  badges: z.array(BadgeBody).max(30).optional(),
});

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof SavingsError) return reply.code(err.statusCode).send({ error: err.message });
  throw err;
}

const who = (req: FastifyRequest) => req.user?.name || req.user?.email || 'web';

export function savingsRoutes(app: FastifyInstance, savings: SavingsService, auth: Guard, admin: Guard, audit: (req: FastifyRequest, action: string, detail: Record<string, unknown>) => void) {
  app.get('/api/savings', { preHandler: auth }, async () => ({
    config: savings.config(),
    kids: savings.kids(),
    recent: savings.recentTx(20),
    levels: savings.config().levels,
    badges: savings.config().badges.map((b) => ({ ...b, text: badgeText(b) })),
    badgeKinds: BADGE_KINDS,
    defaults: { levels: DEFAULT_LEVELS, badges: DEFAULT_BADGES },
  }));

  app.post('/api/savings/tx', { preHandler: auth }, async (req, reply) => {
    const body = NewTx.parse(req.body);
    try {
      const r = savings.addTx({ kidId: body.kidId, kind: body.kind as never, amountCents: body.amountCents, note: body.note }, who(req));
      audit(req, 'savings.tx', { kid: body.kidId, kind: body.kind, cents: body.amountCents });
      return reply.code(201).send(r);
    } catch (err) {
      return fail(reply, err);
    }
  });

  // new piggy bank balance (correction): the difference is recorded as a balance adjustment, outside levels and badges
  app.put('/api/savings/kids/:id/balance', { preHandler: auth }, async (req, reply) => {
    const { id } = KidId.parse(req.params);
    const body = z.object({ balanceCents: z.number().int().min(0).max(10_000_000), note: z.string().trim().max(80).nullable().optional() }).parse(req.body);
    try {
      const r = savings.setBalance(id, body.balanceCents, who(req), body.note);
      audit(req, 'savings.balance', { kid: id, cents: body.balanceCents, diff: r.diffCents });
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/savings/tx/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    try {
      const kid = savings.deleteTx(id);
      audit(req, 'savings.tx.delete', { id });
      return kid;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/savings/kids', { preHandler: admin }, async (req, reply) => {
    try {
      const kid = savings.addKid(NewKid.parse(req.body));
      audit(req, 'savings.kid.add', { id: kid.id, name: kid.name });
      return reply.code(201).send(kid);
    } catch (err) {
      return fail(reply, err);
    }
  });

  // any parent can set a kid's goal, only the admin the name and color (checked below)
  app.patch('/api/savings/kids/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = KidId.parse(req.params);
    const body = PatchKid.parse(req.body);
    if ((body.name !== undefined || body.color !== undefined || body.sort !== undefined) && !req.user?.isAdmin) return reply.code(403).send({ error: "Only the admin can change a kid's name and color" });
    try {
      const kid = savings.updateKid(id, body);
      audit(req, 'savings.kid.update', { id, ...body });
      return kid;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/savings/kids/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = KidId.parse(req.params);
    try {
      savings.removeKid(id);
      audit(req, 'savings.kid.remove', { id });
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.put('/api/savings/config', { preHandler: admin }, async (req) => {
    const body = Config.parse(req.body);
    audit(req, 'savings.config', body);
    return savings.setConfig(body);
  });
}
