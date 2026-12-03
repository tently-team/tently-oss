import { describe, expect, it } from 'vitest';
import { decisionHref } from './decisions';
import { displayTier, restoredStatus, tierOnApproval } from './domain';

describe('decisionHref', () => {
  it('links to the page the enforcement belongs on, with the sheet open', () => {
    expect(decisionHref({ id: 'd1', repoId: 'r1', enforcement: 'BLOCKING' })).toBe(
      '/repos/r1/decisions?d=d1',
    );
    expect(decisionHref({ id: 'd1', repoId: 'r1', enforcement: 'ADVISORY' })).toBe(
      '/repos/r1/patterns?d=d1',
    );
  });
});

describe('curation transitions (mirrors of core)', () => {
  it('approving ratifies only a PROPOSED-tier inference', () => {
    expect(tierOnApproval('PROPOSED')).toBe('EXPLICIT');
    expect(tierOnApproval('MINED')).toBe('MINED');
  });

  it('restore undoes reject and archive, and nothing else', () => {
    expect(restoredStatus('REJECTED')).toBe('PROPOSED');
    expect(restoredStatus('ARCHIVED')).toBe('ACTIVE');
    expect(restoredStatus('SUPERSEDED')).toBeNull();
  });
});

describe('displayTier', () => {
  it('only a proposal reads as Proposed', () => {
    expect(displayTier({ tier: 'PROPOSED', status: 'PROPOSED' })).toBe('PROPOSED');
    // Approved before approvals were stamped EXPLICIT: it is a ratified inference.
    expect(displayTier({ tier: 'PROPOSED', status: 'ACTIVE' })).toBe('EXPLICIT');
    expect(displayTier({ tier: 'PROPOSED', status: 'ARCHIVED' })).toBe('EXPLICIT');
    // Rejected: no tier — the status says it all.
    expect(displayTier({ tier: 'PROPOSED', status: 'REJECTED' })).toBeNull();
    expect(displayTier({ tier: 'MINED', status: 'ACTIVE' })).toBe('MINED');
  });
});
