import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SetupStep } from './overview-data';
import { SetupChecklist, useSetupGuideHidden } from './setup-checklist';

vi.mock('@/components/repos/repo-status', () => ({ RepoStatus: () => null }));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const steps: SetupStep[] = [
  { id: 'install', title: 'Install the GitHub app', detail: '1 repository connected.', done: true },
  {
    id: 'index',
    title: 'Index a repository',
    detail: 'Open Repositories and choose Index on one.',
    done: false,
    link: { href: '/repos', label: 'Repositories' },
  },
  {
    id: 'connect',
    title: 'Connect your coding agent',
    detail: 'Create an API key.',
    done: false,
    link: { href: '/connect', label: 'Connect' },
  },
];

describe('<SetupChecklist>', () => {
  it('shows progress, ticks done steps and links the open ones', () => {
    render(<SetupChecklist steps={steps} onDismiss={vi.fn()} onAddRepo={vi.fn()} />);
    expect(screen.getByText('1 of 3 done')).toBeTruthy();
    expect(screen.getByText('(done)')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Connect/ }).getAttribute('href')).toBe('/connect');
    expect(screen.getByRole('link', { name: /Repositories/ }).getAttribute('href')).toBe('/repos');
  });

  it('opens Add repository from the install step', () => {
    const onAddRepo = vi.fn();
    render(
      <SetupChecklist
        steps={[{ ...steps[0]!, done: false, addRepo: true }]}
        onDismiss={vi.fn()}
        onAddRepo={onAddRepo}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Add repository/ }));
    expect(onAddRepo).toHaveBeenCalled();
  });

  it('can be dismissed', () => {
    const onDismiss = vi.fn();
    render(<SetupChecklist steps={steps} onDismiss={onDismiss} onAddRepo={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the setup guide' }));
    expect(onDismiss).toHaveBeenCalled();
  });
});

describe('useSetupGuideHidden', () => {
  it('remembers a dismissal per workspace', () => {
    const first = renderHook(() => useSetupGuideHidden('org-a'));
    expect(first.result.current.hidden).toBe(false);
    act(() => first.result.current.hide('dismissed'));
    expect(first.result.current.hidden).toBe(true);
    expect(window.localStorage.getItem('tently.setup-guide.org-a')).toBe('dismissed');

    expect(renderHook(() => useSetupGuideHidden('org-a')).result.current.hidden).toBe(true);
    expect(renderHook(() => useSetupGuideHidden('org-b')).result.current.hidden).toBe(false);
  });

  it('still works when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const { result } = renderHook(() => useSetupGuideHidden('org-a'));
    expect(result.current.hidden).toBe(false);
    act(() => result.current.hide('dismissed'));
    expect(result.current.hidden).toBe(true);
  });
});
