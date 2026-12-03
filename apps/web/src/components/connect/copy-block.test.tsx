import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from './copy-block';

const toastError = vi.fn();
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  toastError.mockReset();
  vi.unstubAllGlobals();
});

function stubClipboard(writeText: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
}

describe('<CopyButton>', () => {
  it('flips to Copied on success', async () => {
    const writeText = vi.fn(async () => {});
    stubClipboard(writeText);
    render(<CopyButton value="secret" label="Copy key" />);
    fireEvent.click(screen.getByRole('button', { name: /Copy key/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Copied/ })).toBeTruthy());
    expect(writeText).toHaveBeenCalledWith('secret');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('says so when the browser blocks the clipboard', async () => {
    stubClipboard(async () => {
      throw new Error('NotAllowedError');
    });
    render(<CopyButton value="secret" label="Copy key" />);
    fireEvent.click(screen.getByRole('button', { name: /Copy key/ }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls[0]?.[0]).toBe('Couldn’t copy');
    expect(screen.queryByRole('button', { name: /Copied/ })).toBeNull();
  });
});
