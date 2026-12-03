import { describe, expect, it, vi } from 'vitest';
import { createGitHubApp } from './app.js';

const CONFIG = { appId: '1', privateKey: 'unused-in-this-test', webhookSecret: 's' };

describe('getRepoReadToken', () => {
  it('mints a token scoped to one repo with contents:read only', async () => {
    const gh = createGitHubApp(CONFIG);
    const request = vi.spyOn(gh.app.octokit, 'request').mockResolvedValue({
      data: { token: 'ghs_scoped', expires_at: '2026-09-23T21:00:00Z' },
    } as never);

    const token = await gh.getRepoReadToken(77, 'acme/widgets');

    expect(request).toHaveBeenCalledWith(
      'POST /app/installations/{installation_id}/access_tokens',
      {
        installation_id: 77,
        repositories: ['widgets'],
        permissions: { contents: 'read' },
      },
    );
    expect(token.token).toBe('ghs_scoped');
    expect(token.expiresAt).toBe('2026-09-23T21:00:00Z');
    expect(token.httpsUrl('acme/widgets')).toBe('https://github.com/acme/widgets.git');
    expect(token.authHeader).toBe(
      `Basic ${Buffer.from('x-access-token:ghs_scoped').toString('base64')}`,
    );
  });

  it('rejects a name that is not owner/name before calling GitHub', async () => {
    const gh = createGitHubApp(CONFIG);
    const request = vi.spyOn(gh.app.octokit, 'request');
    await expect(gh.getRepoReadToken(77, 'widgets')).rejects.toThrow(/owner\/name/);
    expect(request).not.toHaveBeenCalled();
  });
});
