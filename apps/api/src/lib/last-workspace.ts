import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

/**
 * The workspace a browser last worked in, so signing in again lands there
 * instead of the personal workspace. A plain long-lived cookie: it only ever
 * names a workspace id, and login checks the account is still a member before
 * using it — a stale or forged value just falls back to the personal one.
 */
export const LAST_WORKSPACE_COOKIE = 'tently_ws';

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

export function rememberWorkspace(reply: FastifyReply, orgId: string, secure: boolean): void {
  reply.setCookie(LAST_WORKSPACE_COOKIE, orgId, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: ONE_YEAR_SECONDS,
  });
}

/** The remembered workspace id, or null when absent or not a uuid. */
export function rememberedWorkspace(request: FastifyRequest): string | null {
  const raw = request.cookies?.[LAST_WORKSPACE_COOKIE];
  return z.string().uuid().safeParse(raw).success ? (raw as string) : null;
}
