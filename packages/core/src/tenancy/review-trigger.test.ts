import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVIEW_TRIGGER_MODE,
  type ReviewTriggerAction,
  reviewTriggerModeSchema,
  shouldReviewOnEvent,
} from './review-trigger.js';

const ACTIONS: ReviewTriggerAction[] = ['opened', 'reopened', 'synchronize'];

describe('reviewTriggerModeSchema', () => {
  it('accepts the three modes and rejects anything else', () => {
    expect(reviewTriggerModeSchema.parse('on_open')).toBe('on_open');
    expect(reviewTriggerModeSchema.parse('on_open_and_commit')).toBe('on_open_and_commit');
    expect(reviewTriggerModeSchema.parse('manual')).toBe('manual');
    expect(() => reviewTriggerModeSchema.parse('never')).toThrow();
  });

  it('defaults to preserve the pre-config behavior (review on open + every commit)', () => {
    expect(DEFAULT_REVIEW_TRIGGER_MODE).toBe('on_open_and_commit');
  });
});

describe('shouldReviewOnEvent', () => {
  it('on_open_and_commit reviews on every reviewable action', () => {
    for (const action of ACTIONS) {
      expect(shouldReviewOnEvent(action, 'on_open_and_commit')).toBe(true);
    }
  });

  it('on_open reviews on open/reopen but not on a new commit', () => {
    expect(shouldReviewOnEvent('opened', 'on_open')).toBe(true);
    expect(shouldReviewOnEvent('reopened', 'on_open')).toBe(true);
    expect(shouldReviewOnEvent('synchronize', 'on_open')).toBe(false);
  });

  it('manual never auto-reviews', () => {
    for (const action of ACTIONS) {
      expect(shouldReviewOnEvent(action, 'manual')).toBe(false);
    }
  });
});
