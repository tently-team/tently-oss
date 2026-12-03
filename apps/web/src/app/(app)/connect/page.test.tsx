import type { ApiKeySummary, CreatedApiKey } from '@/lib/api';
import type { Role } from '@/lib/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectPage from './page';

let role: Role;
let keys: ApiKeySummary[];
const useApiKeys = vi.fn();
const created: CreatedApiKey = {
  id: 'new-key',
  name: 'laptop',
  key: 'tently_secret_value_1234',
  createdAt: new Date().toISOString(),
};

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    role,
    can: (c: string) =>
      c === 'keys.manage' ? role === 'owner' : c === 'keys.create' ? role !== 'viewer' : false,
  }),
}));
vi.mock('@/lib/queries/api-keys', () => ({
  useApiKeys: (opts: unknown) => {
    useApiKeys(opts);
    return { data: keys, isPending: false, isError: false, error: null };
  },
  useCreateApiKey: () => ({
    isPending: false,
    mutate: (_name: string | undefined, o: { onSuccess: (c: CreatedApiKey) => void }) => {
      keys = [
        {
          id: created.id,
          name: created.name,
          createdAt: created.createdAt,
          revokedAt: null,
          lastFour: '1234',
          lastUsedAt: null,
          createdByLogin: 'me',
        },
        ...keys,
      ];
      o.onSuccess(created);
    },
  }),
  useRevokeApiKey: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

beforeEach(() => {
  role = 'member';
  keys = [];
  useApiKeys.mockClear();
});
afterEach(cleanup);

describe('Connect', () => {
  it('lets a member create their own key', () => {
    render(<ConnectPage />);
    expect(screen.getByRole('heading', { name: 'Your API keys' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Create key/ }).length).toBeGreaterThan(0);
  });

  it('shows an owner every key', () => {
    role = 'owner';
    render(<ConnectPage />);
    expect(screen.getByRole('heading', { name: 'API keys' })).toBeTruthy();
  });

  it('gives a viewer the setup and how to get a key, but no create', () => {
    role = 'viewer';
    render(<ConnectPage />);
    expect(screen.getByText(/Viewers can’t create API keys/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create key/ })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toBeTruthy();
  });

  it('reveals a new key once, keeps it out of the agent config, and watches for its first use', () => {
    const { rerender } = render(<ConnectPage />);
    fireEvent.click(screen.getAllByRole('button', { name: /Create key/ })[0] as HTMLElement);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(dialog.querySelector('input') as HTMLInputElement, {
      target: { value: 'laptop' },
    });
    act(() => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Create key' }).at(-1) as HTMLElement);
    });

    expect(screen.getByText(/Copy your key now/)).toBeTruthy();
    expect(useApiKeys).toHaveBeenLastCalledWith({ awaitingFirstUse: 'new-key' });
    expect(screen.getAllByText(/Waiting for first use/).length).toBeGreaterThan(0);

    // The raw key appears in the reveal box and the shell-profile line only.
    const withKey = [...document.querySelectorAll('pre, code')].filter((el) =>
      el.textContent?.includes(created.key),
    );
    expect(withKey.map((el) => el.tagName)).toEqual(['CODE', 'PRE', 'CODE']);
    expect(withKey[1]?.textContent).toContain('export TENTLY_API_KEY');

    // The agent's first request lands.
    keys = keys.map((k) => ({ ...k, lastUsedAt: new Date().toISOString() }));
    rerender(<ConnectPage />);
    expect(screen.getAllByText(/Connected · first request/).length).toBeGreaterThan(0);
  });
});
