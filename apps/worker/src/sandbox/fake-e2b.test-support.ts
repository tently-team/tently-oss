/**
 * Test support: fake E2B sandboxes plus a `fetch` that plays the in-sandbox
 * review server over the REAL `dispatch`, so `e2bReviewWorkspace` runs its whole
 * create → clone → serve → index flow with no network. Shared by the backend's
 * own tests and the review-pr handler test.
 */
import type { CodeGraph, WorkspaceReader } from '@repo/core';
import { CommandExitError, type SandboxOpts } from 'e2b';
import { expect, vi } from 'vitest';
import type { CreateSandbox, SandboxLike } from './e2b-workspace.js';
import { rpcRequestSchema } from './protocol.js';
import { type RpcTargets, dispatch, isAuthorized } from './rpc-server.js';

export const HEAD = 'a'.repeat(40);
export const BASE = 'b'.repeat(40);
export const AUTH_HEADER = 'Basic eC1hY2Nlc3MtdG9rZW46Z2hzX3NlY3JldA==';

export interface FakeSandboxOpts {
  id?: string;
  /** Fail the command whose text includes this. */
  failOn?: string;
  /** Checkout size `du -sk` reports, in KiB. */
  sizeKb?: number;
  /** Health never goes green. */
  unhealthy?: boolean;
  /** The server is OOM-killed during `index`: the call fails and the process is gone. */
  dieOnIndex?: boolean;
  /** `index` fails with a reported error while the server stays up. */
  indexErrors?: boolean;
}

export type FakeSandbox = ReturnType<typeof fakeSandbox>;

export function fakeSandbox(opts: FakeSandboxOpts = {}) {
  const id = opts.id ?? 'sbx-1';
  const commands: Array<{ cmd: string; opts?: Record<string, unknown> }> = [];
  const written: Record<string, string> = {};
  const workspace = { readFile: vi.fn(async () => 'x'), grep: vi.fn(async () => []) };
  const inner: RpcTargets = {
    graph: {
      index: vi.fn(async () => {
        if (opts.indexErrors) throw new Error('tree-sitter: unsupported grammar');
      }),
      detectChanges: vi.fn(async () => ({
        changedSymbols: [],
        affectedProcesses: [],
        risk: 'LOW' as const,
        truncated: false,
      })),
    } as unknown as CodeGraph & { index(): Promise<void> },
    workspace: workspace as unknown as WorkspaceReader,
  };
  let rpcToken = '';
  let serverDead = false;
  const exit = (code: number, stderr = '') =>
    new CommandExitError({ exitCode: code, stdout: '', stderr, error: 'x' });

  const sandbox: SandboxLike = {
    sandboxId: id,
    trafficAccessToken: 'traffic-tok',
    getHost: (port) => `${port}-${id}.e2b.app`,
    files: {
      write: vi.fn(async (path: string, data: string) => {
        written[path] = data;
      }),
    },
    commands: {
      run: vi.fn(async (cmd: string, o?: Record<string, unknown>) => {
        commands.push({ cmd, opts: o });
        if (opts.failOn && cmd.includes(opts.failOn)) throw exit(128, 'fatal: boom');
        if (o?.background) rpcToken = (o.envs as Record<string, string>).TENTLY_RPC_TOKEN!;
        if (cmd.startsWith('pgrep') && serverDead) throw exit(1);
        if (cmd.includes('VmHWM'))
          return { exitCode: 0, stdout: 'VmHWM:\t  512000 kB\nVmHWM:\t  153600 kB\n', stderr: '' };
        if (cmd.startsWith('du '))
          return { exitCode: 0, stdout: `${opts.sizeKb ?? 1024}\n`, stderr: '' };
        if (cmd.includes('rev-parse')) return { exitCode: 0, stdout: `${HEAD}\n`, stderr: '' };
        if (cmd.includes('merge-base')) return { exitCode: 0, stdout: `${BASE}\n`, stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    },
    kill: vi.fn(async () => true),
  };

  /** Answer one HTTP call aimed at this sandbox's server. */
  const serve = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    // E2B's traffic token must ride on every call to the sandbox URL.
    expect(headers.get('e2b-traffic-access-token')).toBe('traffic-tok');
    if (url.endsWith('/health')) {
      return Response.json({ ok: true, result: null }, { status: opts.unhealthy ? 502 : 200 });
    }
    if (!isAuthorized(headers.get('authorization') ?? undefined, rpcToken)) {
      return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
    const req = rpcRequestSchema.parse(JSON.parse(String(init?.body)));
    if (req.op === 'index' && opts.dieOnIndex) {
      serverDead = true;
      throw new TypeError('fetch failed');
    }
    try {
      return Response.json({ ok: true, result: await dispatch(req, inner) });
    } catch (error) {
      return Response.json({ ok: false, error: (error as Error).message });
    }
  };

  return { id, sandbox, commands, written, inner, serve };
}

/**
 * A pool of fakes handed out in order by `create`, with one `fetch` that routes
 * each call to the sandbox its URL names — what E2B's host routing does.
 */
export function fakeFleet(...fakes: FakeSandbox[]) {
  const queue = [...fakes];
  const create = vi.fn<CreateSandbox>(async (_o: SandboxOpts) => {
    const next = queue.shift();
    if (!next) throw new Error('fake fleet exhausted');
    return next.sandbox;
  });
  const fetch = (async (url: string, init?: RequestInit) => {
    const target = fakes.find((f) => url.includes(`-${f.id}.e2b.app`));
    if (!target) throw new Error(`no fake sandbox for ${url}`);
    return target.serve(url, init);
  }) as unknown as typeof globalThis.fetch;
  return { create, fetch };
}

/** A GitHub App fake that mints the repo-scoped token. */
export function fakeTokenApp() {
  return {
    getRepoReadToken: vi.fn(async () => ({
      token: 'ghs_secret',
      expiresAt: null,
      httpsUrl: (n: string) => `https://github.com/${n}.git`,
      authHeader: AUTH_HEADER,
    })),
  };
}
