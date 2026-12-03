/**
 * Email delivery port — declared in `core`, implemented outside (Resend in the
 * API). Kept minimal and provider-agnostic. Following the repo's degrade-gracefully
 * convention (`NoopLlmRouter`, no-op observability), a `NoopEmailSender` logs
 * instead of sending so the app runs without an email provider configured.
 */
import type { Role } from '../tenancy/types.js';

/** A workspace invitation email. */
export interface InviteEmail {
  to: string;
  /** Workspace display name, for the subject/body. */
  workspaceName: string;
  /** Role the invitee will get (never `owner` — invites can't grant ownership). */
  role: Role;
  /** GitHub login of the inviter, for "X invited you". */
  invitedByLogin: string;
  /** Absolute URL of the accept page (`/invite/<token>`). */
  acceptUrl: string;
}

export interface EmailSender {
  /** Send a workspace-invite email. Resolves when queued/sent; throws on hard failure. */
  sendInvite(email: InviteEmail): Promise<void>;
}

/**
 * The default when no provider is configured: log the invite (incl. the accept
 * URL, so links are still recoverable in dev) and succeed. The invite itself is
 * always created regardless — email is delivery, not the source of truth.
 */
export class NoopEmailSender implements EmailSender {
  constructor(private readonly log: (msg: string) => void = () => {}) {}

  async sendInvite(email: InviteEmail): Promise<void> {
    this.log(
      `[email:noop] invite to ${email.to} for "${email.workspaceName}" (${email.role}) — ${email.acceptUrl}`,
    );
  }
}
