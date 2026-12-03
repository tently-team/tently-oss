'use client';

import { Wordmark } from '@/components/brand/logo';
import { API_BASE, githubLoginUrl } from '@/lib/api';
import { DEMO_ENABLED, useAuth } from '@/lib/auth';
import { safeInternalPath } from '@/lib/utils';
import { motion } from 'framer-motion';
import { Github, Loader2, Sparkles } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

const ease = [0.16, 1, 0.3, 1] as const;

export default function LoginPage() {
  return (
    <Suspense>
      <LoginScreen />
    </Suspense>
  );
}

/** What the API's OAuth callback means by `?error=` when it sends a sign-in back here. */
const LOGIN_ERRORS: Record<string, string> = {
  oauth_cancelled: 'GitHub sign-in was cancelled. Continue with GitHub when you’re ready.',
  oauth_state:
    'That sign-in link expired (it was opened in another tab, or with Back). Continue with GitHub to start again.',
  oauth_failed: 'GitHub didn’t complete the sign-in. Continue with GitHub to try again.',
};

function LoginScreen() {
  const { status, signInDemo } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  // Sanitized: `?next=` can only point back into the app, never off-origin.
  const next = safeInternalPath(params.get('next'));
  const [pending, setPending] = useState<'github' | 'demo' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Set by the API's OAuth callback when it sends a sign-in back here.
  const gateError = LOGIN_ERRORS[params.get('error') ?? ''];

  // Already signed in → straight to the console.
  useEffect(() => {
    if (status === 'authed') router.replace(next);
  }, [status, router, next]);

  const withGithub = async () => {
    setPending('github');
    setNote(null);
    // The OAuth flow lives on the API. Probe the exact endpoint (without
    // following its redirect) so a dead backend or an unconfigured OAuth app
    // (503) gets a clear message — and, where the demo exists (dev/previews),
    // degrades into it instead of an error page.
    let reason = 'Tently can’t be reached right now';
    try {
      const res = await fetch(`${API_BASE}/v1/auth/github`, {
        redirect: 'manual',
        credentials: 'include',
        signal: AbortSignal.timeout(6000),
      });
      // A redirect to GitHub surfaces as an opaque redirect (status 0) or 3xx.
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        window.location.assign(githubLoginUrl(next));
        return;
      }
      if (res.status === 429) {
        setNote('Too many sign-in attempts. Wait a minute, then try again.');
        setPending(null);
        return;
      }
      if (res.status === 503) reason = 'GitHub sign-in isn’t configured yet';
    } catch {
      /* unreachable or slow API */
    }
    if (!DEMO_ENABLED) {
      setNote(`${reason}. Try again in a moment.`);
      setPending(null);
      return;
    }
    setNote(`${reason} — starting a demo session instead.`);
    setTimeout(() => {
      signInDemo();
      router.replace(next);
    }, 900);
  };

  const withDemo = () => {
    setPending('demo');
    signInDemo();
    router.replace(next);
  };

  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden">
      {/* ambient */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(48% 42% at 50% 0%, rgba(232,106,77,0.14), transparent 70%), radial-gradient(30% 30% at 84% 18%, rgba(116,165,238,0.06), transparent 70%)',
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[560px] opacity-35"
        style={{
          backgroundImage: 'radial-gradient(circle, rgba(151,152,159,0.14) 1px, transparent 1px)',
          backgroundSize: '26px 26px',
          maskImage: 'radial-gradient(60% 55% at 50% 0%, black 25%, transparent 100%)',
          WebkitMaskImage: 'radial-gradient(60% 55% at 50% 0%, black 25%, transparent 100%)',
        }}
      />

      <header className="relative z-10 mx-auto flex h-14 w-full max-w-6xl items-center px-5">
        <Wordmark />
      </header>

      <main className="relative z-10 flex flex-1 items-center justify-center px-5 pb-20">
        <motion.div
          initial={{ opacity: 0, y: 18, scale: 0.99 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.7, ease }}
          className="w-full max-w-sm"
        >
          {/* gradient border card */}
          <div
            className="rounded-2xl p-px shadow-[0_40px_120px_-40px_rgba(0,0,0,0.9)]"
            style={{
              background:
                'linear-gradient(165deg, rgba(232,106,77,0.4), rgba(255,255,255,0.07) 30%, rgba(255,255,255,0.05) 65%, rgba(167,139,250,0.3))',
            }}
          >
            <div className="rounded-[15px] bg-[#0b0d10]/95 p-7">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                Sign in to Tently
              </h1>
              <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
                Your decision console — curation, findings, and the memory your PRs are reviewed
                against.
              </p>

              <div className="mt-7 space-y-2.5">
                <button
                  type="button"
                  onClick={withGithub}
                  disabled={pending !== null}
                  className="flex h-10 w-full items-center justify-center gap-2.5 rounded-lg bg-foreground text-sm font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  {pending === 'github' ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Github className="size-4" />
                  )}
                  Continue with GitHub
                </button>

                {/* The demo is a dev/preview feature: production builds don't ship it. */}
                {DEMO_ENABLED ? (
                  <>
                    <div className="flex items-center gap-3 py-1">
                      <span className="h-px flex-1 bg-white/[0.08]" />
                      <span className="text-[11px] text-faint">or</span>
                      <span className="h-px flex-1 bg-white/[0.08]" />
                    </div>

                    <button
                      type="button"
                      onClick={withDemo}
                      disabled={pending !== null}
                      className="flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-white/10 text-sm font-medium text-foreground transition-colors hover:bg-white/[0.04] disabled:opacity-60"
                    >
                      {pending === 'demo' ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Sparkles className="size-4 text-anchor" />
                      )}
                      Explore the demo
                    </button>
                  </>
                ) : null}
              </div>

              {gateError ? (
                <p
                  role="alert"
                  className="mt-4 rounded-lg border border-drift/25 bg-drift/[0.07] px-3 py-2 text-[12px] leading-relaxed text-drift"
                >
                  {gateError}
                </p>
              ) : null}

              {note ? (
                <motion.p
                  // biome-ignore lint/a11y/useSemanticElements: an animated note, announced politely
                  role="status"
                  aria-live="polite"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="mt-4 rounded-lg border border-drift/25 bg-drift/[0.07] px-3 py-2 text-[12px] leading-relaxed text-drift"
                >
                  {note}
                </motion.p>
              ) : null}

              <p className="mt-6 text-[11px] leading-relaxed text-faint">
                Signing in creates your personal workspace. We request read access to review PRs —
                source stays ephemeral, never stored.
              </p>
            </div>
          </div>

          <p className="readout mt-5 text-center text-[11px] text-faint">
            no yaml · no rules to write · first review in ~90s
          </p>
        </motion.div>
      </main>
    </div>
  );
}
