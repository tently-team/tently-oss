import { describe, expect, it } from 'vitest';
import { parsePatch } from './diff-view';

describe('parsePatch', () => {
  it('tracks old/new line numbers across a hunk', () => {
    const patch = [
      '@@ -10,3 +10,4 @@',
      ' ctx a',
      '-removed',
      '+added one',
      '+added two',
      ' ctx b',
    ].join('\n');
    const lines = parsePatch(patch);
    expect(lines[0]).toMatchObject({ type: 'hunk' });
    // context line keeps both numbers
    expect(lines[1]).toMatchObject({ type: 'context', oldNo: 10, newNo: 10 });
    // removed advances only the old side
    expect(lines[2]).toMatchObject({ type: 'del', oldNo: 11 });
    expect(lines[2]?.newNo).toBeUndefined();
    // added lines advance only the new side
    expect(lines[3]).toMatchObject({ type: 'add', newNo: 11 });
    expect(lines[4]).toMatchObject({ type: 'add', newNo: 12 });
    // trailing context continues from where both sides now stand
    expect(lines[5]).toMatchObject({ type: 'context', oldNo: 12, newNo: 13 });
  });

  it('ignores the "no newline" marker and handles multiple hunks', () => {
    const patch = [
      '@@ -1,2 +1,2 @@',
      '-a',
      '+A',
      ' b',
      '\\ No newline at end of file',
      '@@ -20,1 +20,2 @@',
      ' x',
      '+y',
    ].join('\n');
    const lines = parsePatch(patch);
    expect(lines.filter((l) => l.type === 'hunk')).toHaveLength(2);
    // second hunk resets numbering from its header
    const secondCtx = lines.find((l) => l.type === 'context' && l.newNo === 20);
    expect(secondCtx).toBeTruthy();
    const y = lines.find((l) => l.type === 'add' && l.text === 'y');
    expect(y?.newNo).toBe(21);
    // the "\ No newline" line is dropped
    expect(lines.some((l) => l.text.startsWith(' No newline'))).toBe(false);
  });
});
