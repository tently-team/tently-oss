import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceParamGate } from './workspace-param-gate';

const switchWorkspace = vi.fn();
let session = { mode: 'live', orgId: 'ws-a' };
vi.mock('@/lib/api', () => ({ switchWorkspace: (id: string) => switchWorkspace(id) }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ session }) }));
vi.mock('@/components/layout/dashboard-skeleton', () => ({
  DashboardSkeleton: () => <p>switching</p>,
}));
const toastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));

const replaceLocation = vi.fn();
beforeEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, replace: replaceLocation, href: window.location.href },
  });
});
afterEach(() => {
  cleanup();
  switchWorkspace.mockReset();
  replaceLocation.mockReset();
  toastError.mockReset();
  session = { mode: 'live', orgId: 'ws-a' };
});

function at(url: string) {
  window.history.replaceState(null, '', url);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...window.location,
      replace: replaceLocation,
      href: `http://localhost${url}`,
      search: new URL(`http://localhost${url}`).search,
    },
  });
}

describe('WorkspaceParamGate', () => {
  it('already in that workspace: just drops ?ws from the address', () => {
    at('/usage?ws=ws-a');
    render(<WorkspaceParamGate>page</WorkspaceParamGate>);
    expect(screen.getByText('page')).toBeTruthy();
    expect(switchWorkspace).not.toHaveBeenCalled();
  });

  it('another workspace the account belongs to: switches, then reloads the same page there', async () => {
    switchWorkspace.mockResolvedValue({});
    at('/settings?tab=ai&ws=ws-b');
    render(<WorkspaceParamGate>page</WorkspaceParamGate>);
    expect(screen.getByText('switching')).toBeTruthy();
    expect(switchWorkspace).toHaveBeenCalledWith('ws-b');
    await waitFor(() => expect(replaceLocation).toHaveBeenCalledWith('/settings?tab=ai'));
  });

  it('a workspace they’re not in: says so and stays', async () => {
    switchWorkspace.mockRejectedValue(new Error('403'));
    at('/settings?ws=ws-x');
    render(<WorkspaceParamGate>page</WorkspaceParamGate>);
    expect(await screen.findByText('page')).toBeTruthy();
    expect(toastError).toHaveBeenCalledWith(
      'That link is for another workspace',
      expect.anything(),
    );
    expect(replaceLocation).not.toHaveBeenCalled();
  });
});
