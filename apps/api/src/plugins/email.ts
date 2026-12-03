import type { EmailSender } from '@repo/core';
import { buildEmailSender } from '@repo/email';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Invite email delivery. Always present: a NoopEmailSender (logs the accept
     * link) when Resend isn't configured, so the app boots without email keys. */
    email: EmailSender;
  }
}

/**
 * Wires the EmailSender (from `@repo/email`) onto the app. Real Resend when
 * RESEND_API_KEY + RESEND_FROM are set; otherwise a no-op that logs the accept
 * link. Templates + the Resend impl live in `@repo/email`. Tests inject a fake
 * via `override`.
 */
export const emailPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config; override?: EmailSender }) => {
    if (opts.override !== undefined) {
      app.decorate('email', opts.override);
      return;
    }
    const sender = buildEmailSender(
      { apiKey: opts.config.RESEND_API_KEY, from: opts.config.RESEND_FROM },
      (msg) => app.log.info(msg),
    );
    if (!opts.config.RESEND_API_KEY || !opts.config.RESEND_FROM) {
      app.log.warn('RESEND_API_KEY/RESEND_FROM not set — invite emails use a no-op sender.');
    }
    app.decorate('email', sender);
  },
  { name: 'email' },
);
