import { describe, expect, it } from 'vitest';
import {
  type E2bReviewWorkspaceOptions,
  SandboxCapacityError,
  e2bReviewWorkspace,
} from './e2b-workspace.js';
import {
  AUTH_HEADER,
  BASE,
  type FakeSandbox,
  HEAD,
  fakeFleet,
  fakeSandbox,
  fakeTokenApp,
} from './fake-e2b.test-support.js';
import { SANDBOX_SERVER_PATH, tierForFileCount } from './template.js';

const ARGS = {
  installationId: 42,
  fullName: 'acme/widgets',
  prNumber: 7,
  baseRef: 'main',
  repoId: 'repo-1',
};

function build(fakes: FakeSandbox[], overrides: Partial<E2bReviewWorkspaceOptions> = {}) {
  const fleet = fakeFleet(...fakes);
  const app = fakeTokenApp();
  const open = e2bReviewWorkspace({
    app,
    apiKey: 'e2b-key',
    sandboxTimeoutMs: 16 * 60_000,
    createSandbox: fleet.create,
    loadServerBundle: async () => '// bundled server',
    fetch: fleet.fetch,
    ...overrides,
  });
  return { open, create: fleet.create, app };
}

const templatesUsed = (create: ReturnType<typeof build>['create']) =>
  create.mock.calls.map(([o]) => o.template);

describe('e2bReviewWorkspace', () => {
  it('locks the sandbox down: github.com only, token on the proxy, private URLs', async () => {
    const fake = fakeSandbox();
    const { open, create, app } = build([fake]);
    const ws = await open(ARGS);

    expect(app.getRepoReadToken).toHaveBeenCalledWith(42, 'acme/widgets');
    const opts = create.mock.calls[0]![0];
    expect(opts.network?.allowOut).toEqual(['github.com']);
    expect(opts.network?.denyOut).toEqual(['0.0.0.0/0']);
    expect(opts.network?.allowPublicTraffic).toBe(false);
    expect(opts.network?.rules).toEqual({
      'github.com': [{ transform: { headers: { Authorization: AUTH_HEADER } } }],
    });
    expect(opts.timeoutMs).toBe(16 * 60_000);

    // The GitHub token never enters the sandbox: not in any command or env.
    const everything = JSON.stringify(fake.commands) + JSON.stringify(fake.written);
    expect(everything).not.toContain('ghs_secret');
    expect(everything).not.toContain(AUTH_HEADER);

    expect(ws.headSha).toBe(HEAD);
    expect(ws.mergeBase).toBe(BASE);
    await ws.cleanup();
  });

  it('clones the PR head and base, uploads + starts the server, and indexes in the sandbox', async () => {
    const fake = fakeSandbox();
    const ws = await build([fake]).open(ARGS);

    const cmds = fake.commands.map((c) => c.cmd);
    expect(cmds).toContain(
      'git fetch --filter=blob:none --quiet origin +refs/heads/main:refs/remotes/origin/main',
    );
    expect(cmds).toContain(
      'git fetch --filter=blob:none --quiet origin +refs/pull/7/head:refs/pr/7',
    );
    expect(cmds).toContain('git checkout --quiet --detach refs/pr/7');
    expect(fake.written[SANDBOX_SERVER_PATH]).toBe('// bundled server');

    const server = fake.commands.find((c) => c.opts?.background);
    expect(server?.cmd).toBe(`node ${SANDBOX_SERVER_PATH}`);
    const envs = server?.opts?.envs as Record<string, string>;
    expect(envs.TENTLY_REPO_DIR).toBe('/home/user/repo');
    expect(envs.TENTLY_RPC_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    // The server lives as long as its sandbox. The SDK's default command
    // timeout (60s) would kill it mid-review — every later call then 502s.
    expect(server?.opts?.timeoutMs).toBe(16 * 60_000);

    expect(fake.inner.graph.index).toHaveBeenCalledOnce();
    // Calls reach the in-sandbox targets through the authenticated transport.
    await ws.codeGraph.detectChanges(ws.mergeBase);
    expect(fake.inner.graph.detectChanges).toHaveBeenCalledWith(BASE);
    expect(await ws.workspace.readFile('a.ts')).toBe('x');
    await ws.cleanup();
  });

  it('cleanup kills the sandbox exactly once', async () => {
    const fake = fakeSandbox();
    const ws = await build([fake]).open(ARGS);
    await ws.cleanup();
    await ws.cleanup();
    expect(fake.sandbox.kill).toHaveBeenCalledOnce();
  });

  it('kills the sandbox and names the step when a git step fails', async () => {
    const fake = fakeSandbox({ failOn: 'refs/pull/7/head' });
    await expect(build([fake]).open(ARGS)).rejects.toThrow(
      /sandbox fetch head failed \(exit 128\): fatal: boom/,
    );
    expect(fake.sandbox.kill).toHaveBeenCalledOnce();
  });

  it('refuses an oversized checkout and kills the sandbox', async () => {
    const fake = fakeSandbox({ sizeKb: 10 * 1024 * 1024 });
    await expect(build([fake], { maxCheckoutBytes: 1024 * 1024 }).open(ARGS)).rejects.toThrow(
      /over the 1048576-byte cap/,
    );
    expect(fake.sandbox.kill).toHaveBeenCalledOnce();
  });

  it('kills the sandbox when the server never comes up', async () => {
    const fake = fakeSandbox({ unhealthy: true });
    await expect(build([fake], { healthTimeoutMs: 50 }).open(ARGS)).rejects.toThrow(
      /never became healthy/,
    );
    expect(fake.sandbox.kill).toHaveBeenCalledOnce();
  });

  it('refuses a repo over the GitHub-reported size cap before creating a sandbox', async () => {
    const { open, create } = build([fakeSandbox()], {
      fetchRepoSizeBytes: async () => 50 * 1024 ** 3,
    });
    await expect(open(ARGS)).rejects.toThrow(/pre-clone cap/);
    expect(create).not.toHaveBeenCalled();
  });

  it('caps the sandbox lifetime at the plan ceiling', async () => {
    const { open, create } = build([fakeSandbox()], { sandboxTimeoutMs: 5 * 60 * 60_000 });
    await (await open(ARGS)).cleanup();
    expect(create.mock.calls[0]![0].timeoutMs).toBe(60 * 60_000);
  });

  describe('size tiers', () => {
    it('sizes the sandbox from the repo file count at the base branch', async () => {
      const countRepoFiles = async (_i: number, _n: string, ref: string) => {
        expect(ref).toBe('main');
        return { files: 20_000, truncated: false };
      };
      const { open, create } = build([fakeSandbox()], { countRepoFiles });
      await (await open(ARGS)).cleanup();
      expect(templatesUsed(create)).toEqual(['tently-review-large']);
    });

    it('uses the base tier when the count is unavailable or fails', async () => {
      const failing = build([fakeSandbox()], {
        countRepoFiles: async () => {
          throw new Error('GitHub 502');
        },
      });
      await (await failing.open(ARGS)).cleanup();
      const noCounter = build([fakeSandbox()]);
      await (await noCounter.open(ARGS)).cleanup();
      expect([...templatesUsed(failing.create), ...templatesUsed(noCounter.create)]).toEqual([
        'tently-review',
        'tently-review',
      ]);
    });

    it('applies the tier suffix to a custom base template name', async () => {
      const { open, create } = build([fakeSandbox()], {
        template: 'staging-review',
        countRepoFiles: async () => ({ files: 10, truncated: true }),
      });
      await (await open(ARGS)).cleanup();
      expect(templatesUsed(create)).toEqual(['staging-review-xl']);
    });

    it('retries ONCE on the next tier when the server dies while indexing (OOM)', async () => {
      const small = fakeSandbox({ id: 'small', dieOnIndex: true });
      const large = fakeSandbox({ id: 'large' });
      const { open, create, app } = build([small, large]);

      const ws = await open(ARGS);

      expect(templatesUsed(create)).toEqual(['tently-review', 'tently-review-large']);
      expect(small.sandbox.kill).toHaveBeenCalledOnce();
      expect(large.inner.graph.index).toHaveBeenCalledOnce();
      // The one token minted up front serves both attempts.
      expect(app.getRepoReadToken).toHaveBeenCalledOnce();
      await ws.cleanup();
      expect(large.sandbox.kill).toHaveBeenCalledOnce();
    });

    it('reports every sandbox it kills, with its tier size, so the review can be costed', async () => {
      const small = fakeSandbox({ id: 'small', dieOnIndex: true });
      const large = fakeSandbox({ id: 'large' });
      const stopped: Array<{ seconds: number; cpuCount: number; memoryMB: number }> = [];
      const ws = await build([small, large]).open({
        ...ARGS,
        onSandboxStopped: (usage) => stopped.push(usage),
      });
      // The out-of-memory base sandbox was billed too, before the large one opened.
      expect(stopped.map((u) => [u.cpuCount, u.memoryMB])).toEqual([[1, 2048]]);
      await ws.cleanup();
      await ws.cleanup();
      expect(stopped.map((u) => [u.cpuCount, u.memoryMB])).toEqual([
        [1, 2048],
        [2, 4096],
      ]);
      expect(stopped.every((u) => u.seconds >= 0)).toBe(true);
    });

    it('gives up after one step up', async () => {
      const small = fakeSandbox({ id: 'small', dieOnIndex: true });
      const large = fakeSandbox({ id: 'large', dieOnIndex: true });
      const { open, create } = build([small, large]);
      await expect(open(ARGS)).rejects.toThrow(SandboxCapacityError);
      expect(create).toHaveBeenCalledTimes(2);
      expect(large.sandbox.kill).toHaveBeenCalledOnce();
    });

    it('does not step up past the largest tier', async () => {
      const xl = fakeSandbox({ id: 'xl', dieOnIndex: true });
      const { open, create } = build([xl], {
        countRepoFiles: async () => ({ files: 90_000, truncated: false }),
      });
      await expect(open(ARGS)).rejects.toThrow(/review server died while indexing/);
      expect(create).toHaveBeenCalledOnce();
    });

    it('does not step up for an index error the live server reported', async () => {
      const fake = fakeSandbox({ indexErrors: true });
      const { open, create } = build([fake]);
      const error = await open(ARGS).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SandboxCapacityError);
      expect((error as Error).message).toMatch(/unsupported grammar/);
      expect(create).toHaveBeenCalledOnce();
      expect(fake.sandbox.kill).toHaveBeenCalledOnce();
    });
  });
});

describe('tierForFileCount', () => {
  it('picks the smallest tier that fits', () => {
    expect(tierForFileCount({ files: 1_800, truncated: false })).toBe(0);
    expect(tierForFileCount({ files: 12_000, truncated: false })).toBe(0);
    expect(tierForFileCount({ files: 12_001, truncated: false })).toBe(1);
    expect(tierForFileCount({ files: 30_001, truncated: false })).toBe(2);
    expect(tierForFileCount({ files: 500_000, truncated: false })).toBe(2);
  });

  it('takes the base tier when unknown and the largest when GitHub truncated the tree', () => {
    expect(tierForFileCount(null)).toBe(0);
    expect(tierForFileCount({ files: 50, truncated: true })).toBe(2);
  });
});
