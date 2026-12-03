import { describe, expect, it } from 'vitest';
import { INDEX_NO_ACCESS_REASON, indexErrorReason } from './index-status.js';

describe('indexErrorReason', () => {
  it('says nothing for a status without an error', () => {
    expect(indexErrorReason('READY', 'stale text')).toBeNull();
    expect(indexErrorReason('PENDING', null)).toBeNull();
    expect(indexErrorReason('INDEXING', null)).toBeNull();
  });

  it('passes the indexer’s customer copy through', () => {
    const limit =
      'This workspace has indexed all 3 repositories its plan includes. Delete one you no longer need, or upgrade, to index this one.';
    expect(indexErrorReason('FAILED', limit)).toBe(limit);
    expect(indexErrorReason('DISCONNECTED', INDEX_NO_ACCESS_REASON)).toBe(INDEX_NO_ACCESS_REASON);
  });

  it('never shows a raw error, only a reason for its kind', () => {
    expect(indexErrorReason('FAILED', 'index-repo timed out after 900000ms')).toMatch(
      /time budget/,
    );
    expect(
      indexErrorReason('FAILED', 'HttpError: API rate limit exceeded for installation 42'),
    ).toMatch(/rate limit/);
    expect(
      indexErrorReason('FAILED', 'AI_APICallError: Provider returned error\n    at foo (x.js:1:1)'),
    ).toMatch(/AI provider/);
    const generic = indexErrorReason(
      'FAILED',
      'TypeError: Cannot read properties of undefined\n    at mine (/app/dist/indexer.js:10:3)',
    );
    expect(generic).toMatch(/unexpected error/);
    expect(generic).not.toMatch(/TypeError|indexer\.js/);
  });

  it('reads the failure kind the indexer tags its error with', () => {
    expect(indexErrorReason('FAILED', '[llm_org_key] Insufficient credits')).toMatch(
      /own OpenRouter key/,
    );
    expect(indexErrorReason('FAILED', '[llm_unavailable] Provider returned error')).toMatch(
      /AI provider was unavailable/,
    );
    expect(indexErrorReason('FAILED', '[too_large] 52MB')).toMatch(/too large/);
    expect(indexErrorReason('FAILED', '[internal] boom')).toMatch(/unexpected error/);
    // An unknown tag falls back to the words, then the generic reason.
    expect(indexErrorReason('FAILED', '[mystery] boom')).toMatch(/unexpected error/);
  });

  it('gives a reason even when the row has no error text', () => {
    expect(indexErrorReason('FAILED', null)).toMatch(/unexpected error/);
    expect(indexErrorReason('DISCONNECTED', null)).toBe(INDEX_NO_ACCESS_REASON);
  });
});
