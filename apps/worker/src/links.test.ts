import { describe, expect, it } from 'vitest';
import { inWorkspace } from './links.js';

describe('workspace links', () => {
  it('adds ws to a dashboard link, keeping its own query', () => {
    expect(inWorkspace('https://app.tently.dev/settings?tab=ai', 'org-1')).toBe(
      'https://app.tently.dev/settings?tab=ai&ws=org-1',
    );
    expect(inWorkspace(undefined, 'org-1')).toBeUndefined();
  });
});
