import type { ApiKeySummary } from '@/lib/api';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyList } from './key-list';

afterEach(cleanup);

const HOUR = 3_600_000;
const key = (over: Partial<ApiKeySummary>): ApiKeySummary => ({
  id: 'k',
  name: 'laptop',
  createdAt: new Date(Date.now() - 48 * HOUR).toISOString(),
  revokedAt: null,
  lastFour: 'ab12',
  lastUsedAt: null,
  createdByLogin: 'mona',
  ...over,
});

function renderList(keys: ApiKeySummary[], over: Partial<Parameters<typeof KeyList>[0]> = {}) {
  const onRevoke = vi.fn();
  render(
    <KeyList
      keys={keys}
      loading={false}
      loadError={null}
      canCreate
      awaitingId={null}
      onCreate={vi.fn()}
      onRevoke={onRevoke}
      revoking={false}
      {...over}
    />,
  );
  return { onRevoke };
}

describe('<KeyList>', () => {
  it('shows who created each key and when it was last used', () => {
    renderList([
      key({ id: 'a', name: 'laptop', lastUsedAt: new Date(Date.now() - 2 * HOUR).toISOString() }),
      key({ id: 'b', name: 'ci', createdByLogin: null }),
    ]);
    expect(screen.getByText(/by mona/)).toBeTruthy();
    expect(screen.getByText(/Last used/).textContent).toMatch(/Last used 2h ago/);
    expect(screen.getByText('Never used')).toBeTruthy();
  });

  it('folds revoked keys under a disclosure', () => {
    renderList([
      key({ id: 'a', name: 'live-key' }),
      key({ id: 'b', name: 'dead-key', revokedAt: new Date().toISOString() }),
    ]);
    expect(screen.queryByText('dead-key')).toBeNull();
    const toggle = screen.getByRole('button', { name: /Revoked \(1\)/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('dead-key')).toBeTruthy();
    // A revoked key has nothing left to revoke.
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
  });

  it('confirms before revoking', () => {
    const { onRevoke } = renderList([key({ id: 'a' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(onRevoke).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke key' }));
    expect(onRevoke).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('waits for a new key’s first use, then shows it connected', () => {
    const { rerender } = render(
      <KeyList
        keys={[key({ id: 'new' })]}
        loading={false}
        loadError={null}
        canCreate
        awaitingId="new"
        onCreate={vi.fn()}
        onRevoke={vi.fn()}
        revoking={false}
      />,
    );
    expect(screen.getByText(/Waiting for first use/)).toBeTruthy();
    rerender(
      <KeyList
        keys={[key({ id: 'new', lastUsedAt: new Date().toISOString() })]}
        loading={false}
        loadError={null}
        canCreate
        awaitingId="new"
        onCreate={vi.fn()}
        onRevoke={vi.fn()}
        revoking={false}
      />,
    );
    expect(screen.getByText(/Connected · first request/)).toBeTruthy();
  });

  it('offers to create a key only to those who can', () => {
    renderList([], { canCreate: false });
    expect(screen.getByText('No API keys yet')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create key/ })).toBeNull();
  });
});
