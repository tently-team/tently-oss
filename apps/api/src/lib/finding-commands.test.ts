import { describe, expect, it } from 'vitest';
import { effectForCommand } from './finding-commands.js';

describe('effectForCommand', () => {
  it('accept resolves the finding with a thumbs-up', () => {
    expect(effectForCommand('accept')).toEqual({
      signal: 'THUMBS_UP',
      state: 'RESOLVED',
      reaction: '+1',
    });
  });

  it('dismiss dismisses the finding with a thumbs-down', () => {
    expect(effectForCommand('dismiss')).toEqual({
      signal: 'THUMBS_DOWN',
      state: 'DISMISSED',
      reaction: '-1',
    });
  });

  it('override dismisses (proceeding despite) with a distinct ack', () => {
    expect(effectForCommand('override')).toEqual({
      signal: 'THUMBS_DOWN',
      state: 'DISMISSED',
      reaction: 'rocket',
    });
  });

  it('flag keeps the finding posted (no state move) with a thumbs-down', () => {
    expect(effectForCommand('flag')).toEqual({
      signal: 'THUMBS_DOWN',
      state: 'POSTED',
      reaction: 'eyes',
    });
  });
});
