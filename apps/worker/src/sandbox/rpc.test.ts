import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CodeGraph, ImpactResult, WorkspaceReader } from '@repo/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RemoteCodeGraph,
  RemoteWorkspaceReader,
  SandboxRpcError,
  httpTransport,
  waitForHealthy,
} from './remote.js';
import { type RpcTargets, createRpcServer, isAuthorized } from './rpc-server.js';

const TOKEN = 'secret-token';

const IMPACT: ImpactResult = {
  target: { uid: 'Function:a.ts:foo', name: 'foo', kind: 'Function', filePath: 'a.ts' },
  direction: 'upstream',
  impacted: [
    {
      symbol: { uid: 'Function:b.ts:bar', name: 'bar', kind: 'Function', filePath: 'b.ts' },
      depth: 1,
      relationType: 'CALLS',
    },
  ],
  risk: 'MEDIUM',
  epistemic: 'APPROXIMATE',
  boundaries: [],
};

function fakeTargets(overrides: Partial<CodeGraph & { index(): Promise<void> }> = {}): RpcTargets {
  const graph = {
    index: vi.fn(async () => {}),
    impact: vi.fn(async () => IMPACT),
    detectChanges: vi.fn(async () => ({
      changedSymbols: [],
      affectedProcesses: [],
      risk: 'LOW' as const,
      truncated: false,
    })),
    symbolContext: vi.fn(),
    trace: vi.fn(),
    search: vi.fn(async () => ({ results: [], truncated: false })),
    ...overrides,
  };
  const workspace: WorkspaceReader = {
    readFile: vi.fn(async (path: string) => `contents of ${path}`),
    grep: vi.fn(async () => [{ path: 'a.ts', line: 1, text: 'foo()' }]),
    readFileAt: vi.fn(async (ref: string, path: string) =>
      path === 'gone.ts' ? null : `${path} at ${ref}`,
    ),
  };
  return { graph, workspace } as unknown as RpcTargets;
}

describe('sandbox RPC (real socket round trip)', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function start(targets: RpcTargets): Promise<string> {
    server = createRpcServer({ token: TOKEN, targets });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('proxies every CodeGraph and WorkspaceReader call through to the targets', async () => {
    const targets = fakeTargets();
    const call = httpTransport({ baseUrl: await start(targets), token: TOKEN });
    const graph = new RemoteCodeGraph(call);
    const workspace = new RemoteWorkspaceReader(call);

    await graph.index();
    expect(targets.graph.index).toHaveBeenCalledOnce();

    expect(await graph.impact({ name: 'foo', maxDepth: 2 })).toEqual(IMPACT);
    expect(targets.graph.impact).toHaveBeenCalledWith({ name: 'foo', maxDepth: 2 });

    expect((await graph.detectChanges('abc123')).risk).toBe('LOW');
    expect(targets.graph.detectChanges).toHaveBeenCalledWith('abc123');

    expect(await workspace.readFile('src/a.ts', { startLine: 2, endLine: 4 })).toBe(
      'contents of src/a.ts',
    );
    expect(targets.workspace.readFile).toHaveBeenCalledWith('src/a.ts', {
      startLine: 2,
      endLine: 4,
    });

    expect(await workspace.grep({ pattern: 'foo' })).toHaveLength(1);

    expect(await workspace.readFileAt('abc123', 'src/a.ts')).toBe('src/a.ts at abc123');
    expect(targets.workspace.readFileAt).toHaveBeenCalledWith('abc123', 'src/a.ts');
    expect(await workspace.readFileAt('abc123', 'gone.ts')).toBeNull();
  });

  it('rejects a call without the bearer token', async () => {
    const call = httpTransport({ baseUrl: await start(fakeTargets()), token: 'wrong' });
    await expect(call('search', { query: 'x' })).rejects.toThrow(/unauthorized/);
  });

  it("surfaces the target's own error message, not a transport failure", async () => {
    const targets = fakeTargets({
      impact: vi.fn(async () => {
        throw new Error('symbol not found: foo');
      }),
    });
    const graph = new RemoteCodeGraph(
      httpTransport({ baseUrl: await start(targets), token: TOKEN }),
    );
    await expect(graph.impact({ name: 'foo' })).rejects.toThrow(SandboxRpcError);
    await expect(graph.impact({ name: 'foo' })).rejects.toThrow(/symbol not found: foo/);
  });

  it('refuses an off-contract result from the sandbox instead of passing it on', async () => {
    const targets = fakeTargets({ impact: vi.fn(async () => ({ bogus: true }) as never) });
    const graph = new RemoteCodeGraph(
      httpTransport({ baseUrl: await start(targets), token: TOKEN }),
    );
    await expect(graph.impact({ name: 'foo' })).rejects.toThrow(/off contract/);
  });

  it('rejects a malformed request with 400', async () => {
    const baseUrl = await start(fakeTargets());
    const res = await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ op: 'rm -rf', args: {} }),
    });
    expect(res.status).toBe(400);
  });

  it('answers health without auth, so readiness can be polled', async () => {
    await expect(waitForHealthy({ baseUrl: await start(fakeTargets()) })).resolves.toBeUndefined();
  });

  it('gives up on a server that never becomes healthy', async () => {
    const neverUp = vi.fn(async () => new Response('', { status: 502 }));
    await expect(
      waitForHealthy({ baseUrl: 'http://x', timeoutMs: 50, intervalMs: 10, fetch: neverUp }),
    ).rejects.toThrow(/never became healthy \(HTTP 502\)/);
  });
});

describe('isAuthorized', () => {
  it('accepts only the exact bearer value', () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorized(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(isAuthorized(TOKEN, TOKEN)).toBe(false);
    expect(isAuthorized(undefined, TOKEN)).toBe(false);
  });
});
