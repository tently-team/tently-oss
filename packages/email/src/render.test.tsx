import { describe, expect, it } from 'vitest';
import { renderInvite } from './render.js';

describe('email templates', () => {
  it('renders the invite email with the workspace, role, and accept link', async () => {
    const html = await renderInvite({
      workspaceName: 'Acme',
      role: 'member',
      invitedByLogin: 'octocat',
      acceptUrl: 'https://app.example/invite/tok123',
    });
    expect(html).toContain('Acme');
    expect(html).toContain('octocat');
    expect(html).toContain('https://app.example/invite/tok123');
    // Brand shell present.
    expect(html).toContain('Tently');
  });
});
