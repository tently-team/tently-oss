import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_KEY_REF,
  CURSOR_KEY_REF,
  DEFAULT_API_URL,
  SetupGuide,
  agentSetups,
  profileSnippet,
} from './setup-guide';

vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

afterEach(cleanup);

const RAW = 'tently_0123456789abcdef';

describe('agent setup snippets', () => {
  it('reference the variable and never carry a key', () => {
    for (const setup of Object.values(agentSetups(DEFAULT_API_URL))) {
      expect(setup.config).not.toContain('tently_');
      expect(setup.init ?? '').not.toContain('tently_');
    }
  });

  it('use each agent’s own env expansion', () => {
    const s = agentSetups(DEFAULT_API_URL);
    expect(CLAUDE_KEY_REF).toBe('${TENTLY_API_KEY}');
    expect(CURSOR_KEY_REF).toBe('${env:TENTLY_API_KEY}');
    expect(JSON.parse(s.claude.config).mcpServers.tently.env).toEqual({
      TENTLY_API_KEY: '${TENTLY_API_KEY}',
    });
    expect(JSON.parse(s.cursor.config).mcpServers.tently.env).toEqual({
      TENTLY_API_KEY: '${env:TENTLY_API_KEY}',
    });
    // Single-quoted, so the shell passes the reference to init unexpanded.
    expect(s.claude.init).toBe("npx @tently/mcp init --agent claude --api-key '${TENTLY_API_KEY}'");
    expect(s.cursor.init).toBe(
      "npx @tently/mcp init --agent cursor --api-key '${env:TENTLY_API_KEY}'",
    );
    expect(s.other.config).toContain('env_vars = ["TENTLY_API_KEY"]');
  });

  it('pin a non-default API origin in the config (not a secret)', () => {
    const s = agentSetups('http://localhost:3001');
    expect(s.claude.init).toContain('--api-url http://localhost:3001');
    expect(JSON.parse(s.claude.config).mcpServers.tently.env.TENTLY_API_URL).toBe(
      'http://localhost:3001',
    );
    expect(agentSetups(DEFAULT_API_URL).claude.init).not.toContain('--api-url');
  });

  it('keep the raw key to the shell-profile line', () => {
    expect(profileSnippet(RAW, DEFAULT_API_URL)).toContain(`export TENTLY_API_KEY="${RAW}"`);
    expect(profileSnippet(RAW, DEFAULT_API_URL)).not.toContain('TENTLY_API_URL');
    expect(profileSnippet(RAW, 'http://localhost:3001')).toContain(
      'export TENTLY_API_URL="http://localhost:3001"',
    );
  });
});

describe('<SetupGuide>', () => {
  it('fills the just-created key into the profile line only', () => {
    const { container } = render(<SetupGuide apiUrl={DEFAULT_API_URL} apiKey={RAW} />);
    const blocks = [...container.querySelectorAll('pre')];
    const withKey = blocks.filter((b) => b.textContent?.includes(RAW));
    expect(withKey).toHaveLength(1);
    expect(withKey[0]?.textContent).toContain('export TENTLY_API_KEY');
    expect(screen.getByText(/Never commit your key/)).toBeTruthy();
  });

  it('has a tab per agent', () => {
    render(<SetupGuide apiUrl={DEFAULT_API_URL} apiKey={null} />);
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Cursor' })).toBeTruthy();
    const other = screen.getByRole('tab', { name: 'Other agents' });
    // Radix tabs activate on mousedown/focus, not click.
    fireEvent.mouseDown(other);
    expect(screen.getByLabelText('Codex MCP configuration').textContent).toContain(
      '[mcp_servers.tently]',
    );
  });
});
