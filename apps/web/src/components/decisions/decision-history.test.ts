import { describe, expect, it } from 'vitest';
import { describeHistoryEvent } from './decision-history';

describe('describeHistoryEvent', () => {
  it('says how a decision entered the store', () => {
    expect(
      describeHistoryEvent({ action: 'decision.created', data: { tier: 'MINED' } }).summary,
    ).toBe('mined it from the repository’s history');
    expect(
      describeHistoryEvent({ action: 'decision.created', data: { tier: 'MANUAL' } }).summary,
    ).toBe('added it');
    expect(describeHistoryEvent({ action: 'decision.imported', data: {} }).summary).toBe(
      'imported it from a document',
    );
  });

  it('names each curation step, and where a restore went', () => {
    expect(describeHistoryEvent({ action: 'decision.approved', data: {} }).summary).toBe(
      'approved it',
    );
    expect(describeHistoryEvent({ action: 'decision.rejected', data: {} }).summary).toBe(
      'rejected it',
    );
    expect(
      describeHistoryEvent({
        action: 'decision.restored',
        data: { from: 'REJECTED', to: 'PROPOSED' },
      }).summary,
    ).toBe('restored it to the review queue');
    expect(
      describeHistoryEvent({ action: 'decision.restored', data: { to: 'ACTIVE' } }).summary,
    ).toBe('restored it');
  });

  it('lists the fields an edit changed, with the compact before → after', () => {
    const { summary, detail } = describeHistoryEvent({
      action: 'decision.edited',
      data: {
        fields: ['title', 'enforcement', 'scope'],
        title: { from: 'Old', to: 'New' },
        enforcement: { from: 'ADVISORY', to: 'BLOCKING' },
        scope: { from: { includePaths: [] }, to: { includePaths: ['apps/api/**'] } },
      },
    });
    expect(summary).toBe('edited the title, enforcement and scope');
    expect(detail).toBe('Title: “Old” → “New” · Now a decision · Applies to apps/api/**');
  });

  it('reads an event with missing data without throwing', () => {
    expect(describeHistoryEvent({ action: 'decision.edited', data: {} })).toEqual({
      summary: 'edited it',
      detail: null,
    });
  });
});
