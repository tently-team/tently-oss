import { createHmac, timingSafeEqual } from 'node:crypto';
import { type ReviewTriggerMode, reviewTriggerModeSchema } from '@repo/core';

/**
 * The review mode a user picks before installing the GitHub App rides through
 * GitHub as the install link's `state` and comes back on the setup callback, a
 * GET any site could send an owner's browser to. So it is signed for the
 * session that asked for it — `<mode>.<issued-at>.<mac>` over the workspace and
 * user, valid for an hour — and a callback with anything else falls back to the
 * default rule. Stateless: nothing is stored.
 */
const MAX_AGE_S = 60 * 60;

function mac(secret: string, who: { orgId: string; userId: string }, mode: string, iat: number) {
  return createHmac('sha256', secret)
    .update(`install-state:${who.orgId}:${who.userId}:${mode}:${iat}`)
    .digest('base64url')
    .slice(0, 22);
}

/** A `state` for `mode`, signed for this workspace and user. */
export function signInstallState(
  secret: string,
  who: { orgId: string; userId: string },
  mode: ReviewTriggerMode,
  now: number = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  return `${mode}.${iat}.${mac(secret, who, mode, iat)}`;
}

/** The mode a signed `state` carries, or null when it isn't one we issued to this session lately. */
export function verifyInstallState(
  secret: string,
  who: { orgId: string; userId: string },
  state: string | undefined,
  now: number = Date.now(),
): ReviewTriggerMode | null {
  const [mode, iatRaw, given, ...rest] = (state ?? '').split('.');
  if (rest.length > 0 || !mode || !iatRaw || !given) return null;
  const parsed = reviewTriggerModeSchema.safeParse(mode);
  const iat = Number(iatRaw);
  if (!parsed.success || !Number.isSafeInteger(iat)) return null;
  const age = Math.floor(now / 1000) - iat;
  if (age < -60 || age > MAX_AGE_S) return null;
  const expected = Buffer.from(mac(secret, who, mode, iat));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return parsed.data;
}

/** The install URL with a signed `state` for each review mode. */
export function installUrlsFor(
  installUrl: string,
  secret: string,
  who: { orgId: string; userId: string },
): Record<ReviewTriggerMode, string> {
  const withState = (mode: ReviewTriggerMode) => {
    const url = new URL(installUrl);
    url.searchParams.set('state', signInstallState(secret, who, mode));
    return url.toString();
  };
  return {
    manual: withState('manual'),
    on_open: withState('on_open'),
    on_open_and_commit: withState('on_open_and_commit'),
  };
}
