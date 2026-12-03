import { type EmailSender, type InviteEmail, NoopEmailSender } from '@repo/core';
import { renderInvite } from './render.js';

/** How long one send may take before it counts as failed. */
const SEND_TIMEOUT_MS = 10_000;

/**
 * Resend-backed EmailSender. Renders React Email templates to HTML and posts to
 * Resend's REST API with `fetch` (no SDK). Selected only when both an API key and
 * a verified `from` are configured; otherwise `buildEmailSender` returns a
 * `NoopEmailSender` so the app runs without email — the invite is always created
 * regardless (email is delivery, not the source of truth).
 */
export class ResendEmailSender implements EmailSender {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async sendInvite(email: InviteEmail): Promise<void> {
    const html = await renderInvite({
      workspaceName: email.workspaceName,
      role: email.role,
      invitedByLogin: email.invitedByLogin,
      acceptUrl: email.acceptUrl,
    });
    await this.send({
      to: email.to,
      subject: `${email.invitedByLogin} invited you to ${email.workspaceName} on Tently`,
      html,
    });
  }

  /** One place that talks to Resend — reused by future template sends. */
  async send(msg: { to: string; subject: string; html: string }): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, ...msg }),
      // A hung request must not hold up whoever is sending.
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`Resend send failed (${res.status}): ${detail}`);
    }
  }
}

/** Resend when configured (apiKey + from), else a logging no-op. */
export function buildEmailSender(
  opts: { apiKey?: string; from?: string },
  log: (msg: string) => void = () => {},
): EmailSender {
  if (opts.apiKey && opts.from) return new ResendEmailSender(opts.apiKey, opts.from);
  return new NoopEmailSender(log);
}
