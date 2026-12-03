import { describe, expect, it } from 'vitest';
import { UnsupportedDocTypeError, extractDocText } from './doc-text.js';

describe('extractDocText', () => {
  it('reads UTF-8 text from a .txt file', async () => {
    const text = await extractDocText(Buffer.from('hello\nworld'), 'notes.txt');
    expect(text).toBe('hello\nworld');
  });

  it('reads a .md file', async () => {
    const text = await extractDocText(Buffer.from('# Title\n\nbody'), 'spec.md');
    expect(text).toContain('# Title');
  });

  it('trims surrounding whitespace', async () => {
    const text = await extractDocText(Buffer.from('   spaced   '), 'a.txt');
    expect(text).toBe('spaced');
  });

  it('rejects an unsupported extension', async () => {
    await expect(extractDocText(Buffer.from('MZ'), 'app.exe')).rejects.toBeInstanceOf(
      UnsupportedDocTypeError,
    );
  });

  it('rejects a file with no extension', async () => {
    await expect(extractDocText(Buffer.from('x'), 'README')).rejects.toBeInstanceOf(
      UnsupportedDocTypeError,
    );
  });
});
