import { UNTRUSTED_SENTINEL } from '@repo/core';
import { describe, expect, it } from 'vitest';
import {
  loadMiningPrompts,
  loadReviewPrompts,
  loadServiceDetectionPrompt,
  stripPromptChangelog,
  stripPromptHeader,
} from './prompts.js';

describe('stripPromptHeader', () => {
  it('removes a leading HTML-comment header plus the blank lines after it', () => {
    const raw = [
      '<!--',
      '  Source-of-truth system prompt for something.',
      '',
      '  Changelog:',
      '  - v1: initial.',
      '-->',
      '',
      '',
      'You are the actual prompt body.',
      '',
      'More instructions follow.',
    ].join('\n');

    expect(stripPromptHeader(raw)).toBe(
      'You are the actual prompt body.\n\nMore instructions follow.',
    );
  });

  it('leaves a header-less prompt unchanged (aside from trimming)', () => {
    const raw = '\nYou are a decision miner.\n\nSome more text.\n';
    expect(stripPromptHeader(raw)).toBe('You are a decision miner.\n\nSome more text.');
  });

  it('does not strip a comment that appears mid-body', () => {
    const raw = [
      'You are the actual prompt body.',
      '',
      '<!-- this note is part of the prompt content, not file doc -->',
      '',
      'More instructions follow.',
    ].join('\n');

    expect(stripPromptHeader(raw)).toBe(raw);
  });

  it('removes only a single leading comment block, not ones after it', () => {
    const raw = [
      '<!-- file doc -->',
      '',
      '<!-- a second comment, part of the prompt body -->',
      '',
      'Body text.',
    ].join('\n');

    expect(stripPromptHeader(raw)).toBe(
      '<!-- a second comment, part of the prompt body -->\n\nBody text.',
    );
  });
});

describe('loadReviewPrompts', () => {
  it('strips the leading HTML-comment file-doc header from every real prompt file', async () => {
    const prompts = await loadReviewPrompts();
    for (const [name, text] of Object.entries(prompts)) {
      expect(
        text.startsWith('<!--'),
        `${name} prompt should not start with a file-doc comment`,
      ).toBe(false);
    }
  });
});

describe('stripPromptChangelog', () => {
  it('removes a trailing changelog section and everything after it', () => {
    const raw = [
      'You are a miner.',
      '',
      '## Changelog',
      '',
      '- v4 — tightened BOUNDARY to import rules ONLY.',
      '- v5 — added the two-file test.',
    ].join('\n');
    expect(stripPromptChangelog(raw)).toBe('You are a miner.');
  });

  it('matches any heading level, case-insensitively', () => {
    expect(stripPromptChangelog('body\n\n# CHANGELOG\n\nv1')).toBe('body');
    expect(stripPromptChangelog('body\n\n### changelog\n\nv1')).toBe('body');
  });

  it('leaves a prompt without a changelog heading unchanged', () => {
    const raw = 'You are a miner.\n\n# Output\n\nEmit JSON.';
    expect(stripPromptChangelog(raw)).toBe(raw);
  });

  it('does not match a heading that merely mentions the word', () => {
    const raw = 'body\n\n# Changelog entries are not decisions\n\nkeep this';
    expect(stripPromptChangelog(raw)).toBe(raw);
  });
});

describe('loadMiningPrompts', () => {
  it('ships no changelog or file-doc header to the model', async () => {
    const prompts = await loadMiningPrompts();
    for (const [name, text] of Object.entries(prompts)) {
      expect(text, name).not.toMatch(/^#{1,6}[ \t]+changelog[ \t]*$/im);
      expect(text.startsWith('<!--'), name).toBe(false);
    }
  });

  /**
   * Anthropic will not cache a prompt prefix below ~4,096 tokens on Haiku, and
   * the cache breakpoint sits on the system message — so a prompt under the
   * floor is re-sent at full price on every call (measured: `cached: 0` across a
   * whole index run, ~49% of its input tokens).
   *
   * **The guard is deliberately asymmetric**, because the two prompts have very
   * different call counts and the floor only pays on one of them. Cache writes
   * cost 1.25x and reads 0.1x, so crossing it is break-even at two calls and a
   * large win at twelve:
   *
   * - `pr` runs once per mined PR — 12 in a measured run, up to 1,000 at the
   *   default `prMiningLimit`. Above the floor that run costs ~72% less.
   * - `markdown` runs once per mineable doc — 2 in the same run, once source
   *   filtering removed READMEs and changelogs. Padding it to reach the floor
   *   would buy nothing and cost prompt quality, so its length is set purely by
   *   what makes the extraction accurate.
   *
   * Chars/3.5 is a deliberately conservative token estimate for English markdown.
   */
  it('keeps the PR mining prompt above the Anthropic prompt-cache floor', async () => {
    const CACHE_FLOOR_TOKENS = 4_096;
    const { pr } = await loadMiningPrompts();
    expect(pr.length / 3.5, `pr (${pr.length} chars)`).toBeGreaterThan(CACHE_FLOOR_TOKENS);
  });
});

describe('untrusted-data fence markers', () => {
  // Several prompts quote the fence that `wrapUntrusted` puts around repository text, so
  // the model knows where data begins and ends. Changing the sentinel without updating
  // those prompts would leave them describing a fence that never appears.
  it('every prompt that quotes a fence quotes the current sentinel', async () => {
    const mining = await loadMiningPrompts();
    const review = await loadReviewPrompts();
    const prompts: Record<string, string> = {
      ...mining,
      ...review,
      services: await loadServiceDetectionPrompt(),
    };
    for (const [name, text] of Object.entries(prompts)) {
      for (const [quoted] of text.matchAll(/TENTLY-UNTRUSTED-DATA-[0-9a-f]+/g)) {
        expect(quoted, name).toBe(UNTRUSTED_SENTINEL);
      }
    }
  });
});
