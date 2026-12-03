'use client';

import { EmptyState } from '@/components/empty-state';
import { DashboardSkeleton } from '@/components/layout/dashboard-skeleton';
import { Button } from '@/components/ui/button';
import { CloudOff, RotateCw } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type ApiUser, logout as apiLogout, probeSession } from './api';
import { DEFAULT_DEMO_ORG_ID, demoWorkspaceById } from './demo';
import type { Role } from './types';

/**
 * Session layer for the dashboard.
 *
 * Two modes, resolved in order:
 *  1. `live`  — a real API session cookie (GitHub OAuth via apps/api).
 *  2. `demo`  — a local, self-issued session (localStorage) so the product is
 *     fully explorable without the API running. The login page issues it.
 *
 * `<AuthGate>` wraps the (app) route group: unauthenticated visitors are
 * redirected to /login with the original destination preserved.
 */

const DEMO_KEY = 'tently.demo-session';

/**
 * Set by an explicit sign-out so `<AuthGate>` bounces to a clean `/login`
 * instead of stashing the current deep path as `?next=`. Without this, signing
 * out of one account and into another (or the demo) would redirect to the old
 * account's URL — whose repo/finding ids don't exist for the new session.
 * Module-scoped: the app has a single auth provider, and it must survive the
 * unmount/redirect that sign-out triggers.
 */
let intentionalSignOut = false;
export function markIntentionalSignOut() {
  intentionalSignOut = true;
}

export interface Session {
  mode: 'live' | 'demo';
  login: string;
  /** Active workspace id. In demo this is the seeded workspace id ('demo' or
   * 'demo-viewer-ws'), so the switcher and role-aware UI work offline. */
  orgId: string;
  orgName: string;
  /** The org's GitHub login/slug — null in demo and when unknown in live. */
  orgLogin: string | null;
  /** The caller's role in the active workspace (demo: owner in your workspace,
   * viewer in the external one — so read-only gating is exercisable). */
  role: Role;
}

/**
 * `offline`: the API couldn't answer /me (network error, timeout, 5xx) and
 * there's no demo session — not the same as signed out, so a signed-in user
 * mid-deploy gets a retry screen instead of /login.
 */
type Status = 'loading' | 'authed' | 'unauthed' | 'offline';

function liveSession(me: ApiUser): Session {
  return {
    mode: 'live',
    login: me.githubLogin,
    orgId: me.orgId,
    orgName: me.orgName,
    orgLogin: me.orgLogin,
    role: me.role,
  };
}

interface AuthValue {
  status: Status;
  session: Session | null;
  signInDemo: () => void;
  /** Switch the active workspace locally in demo (live switching goes through
   * the API). No-op when not in a demo session. */
  switchDemoWorkspace: (orgId: string) => void;
  signOut: () => Promise<void>;
  /**
   * Re-read the session from the API — after anything that changes what it
   * carries (rename, role, workspace switch). No-op in demo.
   */
  refreshSession: () => Promise<void>;
  /**
   * The API answered 401 mid-use: drop the live session so `<AuthGate>` sends
   * the user to /login (keeping where they were). Without this the login page
   * still sees `authed` and bounces straight back — a redirect loop.
   */
  expireSession: () => void;
}

const AuthContext = createContext<AuthValue | null>(null);

/** Build a demo session pinned to a seeded workspace (identity + role). */
function demoSession(login: string, activeOrgId: string): Session {
  const ws = demoWorkspaceById(activeOrgId);
  return {
    mode: 'demo',
    login,
    orgId: ws.id,
    orgName: ws.name,
    orgLogin: ws.githubLogin,
    role: ws.role,
  };
}

/**
 * Demo mode is a dev/preview convenience, not a production feature: anyone can
 * self-issue a demo session, so keep it out of the production bundle's reach
 * unless explicitly turned on (audit L6). Both env values are inlined at build.
 */
export const DEMO_ENABLED =
  process.env.NODE_ENV !== 'production' || process.env.NEXT_PUBLIC_ENABLE_DEMO === 'true';

function readDemoSession(): Session | null {
  if (!DEMO_ENABLED) return null;
  try {
    const raw = localStorage.getItem(DEMO_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { login?: string; activeOrgId?: string };
    if (!parsed.login) return null;
    return demoSession(parsed.login, parsed.activeOrgId ?? DEFAULT_DEMO_ORG_ID);
  } catch {
    return null;
  }
}

export function issueDemoSession(login = 'demo-user', activeOrgId = DEFAULT_DEMO_ORG_ID) {
  if (!DEMO_ENABLED) return;
  localStorage.setItem(DEMO_KEY, JSON.stringify({ login, activeOrgId }));
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [session, setSession] = useState<Session | null>(null);

  // Resolve the session: a live cookie session wins; the demo session is the
  // offline fallback. Only a 401/403 from the API counts as signed out.
  const resolve = useCallback(async () => {
    const probe = await probeSession();
    if (probe.kind === 'user') {
      setSession(liveSession(probe.user));
      setStatus('authed');
      return;
    }
    const demo = readDemoSession();
    if (demo) {
      setSession(demo);
      setStatus('authed');
      return;
    }
    setSession(null);
    setStatus(probe.kind === 'unreachable' ? 'offline' : 'unauthed');
  }, []);

  useEffect(() => {
    void resolve();
  }, [resolve]);

  // Safety net: `loading` must never persist. The probe itself times out, but
  // if anything hangs, show the retry screen rather than an endless spinner.
  useEffect(() => {
    if (status !== 'loading') return;
    const timer = setTimeout(() => {
      setStatus((s) => (s === 'loading' ? 'offline' : s));
    }, 10_000);
    return () => clearTimeout(timer);
  }, [status]);

  const sessionRef = useRef(session);
  sessionRef.current = session;

  const refreshSession = useCallback(async () => {
    if (sessionRef.current?.mode !== 'live') return;
    const probe = await probeSession();
    if (probe.kind === 'user') setSession(liveSession(probe.user));
    else if (probe.kind === 'signed-out') {
      setSession(null);
      setStatus('unauthed');
    }
    // Unreachable: keep what we have; the next refresh or request will tell.
  }, []);

  const expireSession = useCallback(() => {
    if (sessionRef.current?.mode !== 'live') return;
    setSession(null);
    setStatus('unauthed');
  }, []);

  const signInDemo = useCallback(() => {
    if (!DEMO_ENABLED) return;
    issueDemoSession();
    setSession(demoSession('demo-user', DEFAULT_DEMO_ORG_ID));
    setStatus('authed');
  }, []);

  const switchDemoWorkspace = useCallback((orgId: string) => {
    setSession((prev) => {
      if (prev?.mode !== 'demo') return prev;
      issueDemoSession(prev.login, orgId);
      return demoSession(prev.login, orgId);
    });
  }, []);

  const signOut = useCallback(async () => {
    // Flag this as an explicit sign-out so AuthGate lands on a clean /login
    // (no ?next=) — signing into another account won't reuse this one's URL.
    markIntentionalSignOut();
    localStorage.removeItem(DEMO_KEY);
    if (session?.mode === 'live') {
      try {
        await apiLogout();
      } catch {
        /* session cookie may already be gone */
      }
    }
    setSession(null);
    setStatus('unauthed');
  }, [session]);

  const value = useMemo(
    () => ({
      status,
      session,
      signInDemo,
      switchDemoWorkspace,
      signOut,
      refreshSession,
      expireSession,
    }),
    [status, session, signInDemo, switchDemoWorkspace, signOut, refreshSession, expireSession],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within <AuthProvider>');
  return ctx;
}

/** Like `useAuth` but returns null instead of throwing when there is no
 * provider — for low-level query hooks that only read `session` and must stay
 * usable in isolation (e.g. unit tests that render a hook without the shell). */
export function useOptionalAuth(): AuthValue | null {
  return useContext(AuthContext);
}

/** Blocks the console shell until the session resolves; bounces to /login. */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { status } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (status === 'unauthed') {
      // After an explicit sign-out, land on a clean /login so signing into a
      // different account doesn't bounce back to the previous account's URL
      // (whose repo/finding ids belong to a different workspace). Cold visits
      // and session expiry still preserve the destination via ?next=.
      if (intentionalSignOut) {
        intentionalSignOut = false;
        router.replace('/login');
      } else {
        // With the query string: onboarding's `?installation_id=` must survive login.
        router.replace(`/login?next=${encodeURIComponent(`${pathname}${window.location.search}`)}`);
      }
    }
  }, [status, router, pathname]);

  if (status === 'authed') return children;

  // Only show the loading shell while the session is actually resolving. Once
  // unauthed, render nothing — the effect above redirects to /login, and the
  // hard timeout in AuthProvider guarantees we reach this state.
  if (status === 'loading') return <DashboardSkeleton />;
  if (status === 'offline') return <ApiUnreachable onRetry={() => window.location.reload()} />;
  return null;
}

/** The API couldn't answer: say so, with a retry — not a bounce to /login. */
function ApiUnreachable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <EmptyState
        className="w-full max-w-md border-solid bg-surface"
        icon={<CloudOff className="size-7" />}
        title="Can’t reach Tently right now"
        body="The service didn’t answer. It may be restarting — try again in a moment."
        action={
          <Button variant="primary" size="sm" onClick={onRetry}>
            <RotateCw className="size-3.5" /> Try again
          </Button>
        }
      />
    </div>
  );
}
