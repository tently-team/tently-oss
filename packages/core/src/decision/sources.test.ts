import { describe, expect, it } from 'vitest';
import {
  classifySourceAuthority,
  extractDecisionSections,
  isGeneratedDocument,
  isMineableSource,
  isSectionScopedSource,
  resolveMinedTier,
  stripGeneratedBlocks,
} from './sources.js';

describe('classifySourceAuthority', () => {
  it('treats the rulebook files as canonical wherever they sit', () => {
    for (const path of [
      'CLAUDE.md',
      'AGENTS.md',
      'CONTRIBUTING.md',
      'ARCHITECTURE.md',
      'packages/api/CONTRIBUTING.md',
      '.cursorrules',
      '.cursor/rules/house-style.mdc',
    ]) {
      expect(classifySourceAuthority(path), path).toBe('CANONICAL');
    }
  });

  it('treats ADR and decision directories as canonical', () => {
    for (const path of [
      'docs/adr/0001-example.md',
      'docs/adrs/0007-use-sqlite.md',
      'decisions/002-no-external-db.md',
      'docs/architecture/tenancy.md',
    ]) {
      expect(classifySourceAuthority(path), path).toBe('CANONICAL');
    }
  });

  it('excludes changelogs at every depth — measured 0 useful decisions', () => {
    for (const path of ['CHANGELOG.md', 'docs/CHANGELOG.md', 'packages/core/CHANGELOG.md']) {
      expect(classifySourceAuthority(path), path).toBe('EXCLUDED');
    }
  });

  it('treats a README as supporting but section-scoped, never canonical', () => {
    for (const path of ['README.md', 'packages/core/README.md', 'apps/worker/README.md']) {
      expect(classifySourceAuthority(path), path).toBe('SUPPORTING');
      expect(isSectionScopedSource(path), path).toBe(true);
    }
    // Everything else is read whole.
    expect(isSectionScopedSource('CONTRIBUTING.md')).toBe(false);
    expect(isSectionScopedSource('docs/onboarding.md')).toBe(false);
  });

  it('excludes work-in-progress documents — intent not yet ratified', () => {
    for (const path of [
      'migration-plan.md',
      'security-audit.md',
      'rewrite-progress.md',
      'docs/nav-proposal.md',
      'docs/0003-rfc.md',
    ]) {
      expect(classifySourceAuthority(path), path).toBe('EXCLUDED');
    }
  });

  it('excludes sample code and agent skill directories', () => {
    for (const path of [
      'examples/workflows/README.md',
      'examples/workflows/guide.md',
      '.claude/skills/gitnexus/gitnexus-cli/SKILL.md',
      'node_modules/foo/CONTRIBUTING.md',
      'test/__fixtures__/CLAUDE.md',
    ]) {
      expect(classifySourceAuthority(path), path).toBe('EXCLUDED');
    }
  });

  it('lets an exclusion beat a would-be canonical match', () => {
    // Under an excluded dir, even a rulebook filename is out.
    expect(classifySourceAuthority('examples/CONTRIBUTING.md')).toBe('EXCLUDED');
    expect(classifySourceAuthority('examples/README.md')).toBe('EXCLUDED');
  });

  it('treats general docs/ prose as supporting', () => {
    expect(classifySourceAuthority('docs/onboarding.md')).toBe('SUPPORTING');
    expect(classifySourceAuthority('doc/security-model.md')).toBe('SUPPORTING');
  });

  it('defaults to excluded for anything unrecognised', () => {
    expect(classifySourceAuthority('random.md')).toBe('EXCLUDED');
    expect(classifySourceAuthority('src/notes-to-self.md')).toBe('EXCLUDED');
    expect(classifySourceAuthority('')).toBe('EXCLUDED');
  });

  it('isMineableSource is the inverse of an EXCLUDED classification', () => {
    expect(isMineableSource('CONTRIBUTING.md')).toBe(true);
    expect(isMineableSource('docs/onboarding.md')).toBe(true);
    // A README is mineable, but only its decision-bearing sections are read.
    expect(isMineableSource('README.md')).toBe(true);
    expect(isMineableSource('CHANGELOG.md')).toBe(false);
  });
});

describe('resolveMinedTier', () => {
  it('auto-accepts only a confident decision from a canonical source', () => {
    expect(resolveMinedTier({ authority: 'CANONICAL', confidence: 0.9 })).toBe('MINED');
    expect(resolveMinedTier({ authority: 'CANONICAL', confidence: 0.8 })).toBe('MINED');
  });

  it('holds back a low-confidence canonical decision', () => {
    expect(resolveMinedTier({ authority: 'CANONICAL', confidence: 0.79 })).toBe('PROPOSED');
  });

  it('never auto-accepts a non-canonical source, however confident', () => {
    expect(resolveMinedTier({ authority: 'SUPPORTING', confidence: 1 })).toBe('PROPOSED');
    expect(resolveMinedTier({ authority: 'EXCLUDED', confidence: 1 })).toBe('PROPOSED');
  });
});

describe('stripGeneratedBlocks', () => {
  it('removes a tool-injected region and keeps the human prose', () => {
    const content = [
      '# House rules',
      '',
      'Never import db from api.',
      '',
      '<!-- gitnexus:start -->',
      '## GitNexus',
      'MUST run impact analysis before editing any symbol.',
      '<!-- gitnexus:end -->',
      '',
      'Always scope queries by org.',
    ].join('\n');

    const stripped = stripGeneratedBlocks(content);
    expect(stripped).toContain('Never import db from api.');
    expect(stripped).toContain('Always scope queries by org.');
    expect(stripped).not.toContain('impact analysis');
  });

  it('empties a document that is entirely generated', () => {
    const content = '<!-- gitnexus:start -->\nAll tool boilerplate.\n<!-- gitnexus:end -->';
    expect(stripGeneratedBlocks(content)).toBe('');
  });

  it('only pairs a marker with its own closing tag', () => {
    const content = '<!-- a:start -->x<!-- a:end -->keep<!-- b:start -->y<!-- b:end -->';
    expect(stripGeneratedBlocks(content)).toBe('keep');
  });

  it('leaves ordinary markdown untouched', () => {
    const content = '# Rules\n\nUse Protocols over inheritance.';
    expect(stripGeneratedBlocks(content)).toBe(content);
  });
});

describe('isGeneratedDocument', () => {
  it('detects a self-declared generated file', () => {
    expect(isGeneratedDocument('<!-- Generated by protoc. Do not edit. -->\n# API')).toBe(true);
    expect(isGeneratedDocument('<!-- AUTO-GENERATED -->\ncontent')).toBe(true);
  });

  it('does not flag a normal document', () => {
    expect(isGeneratedDocument('# Contributing\n\nWe use Protocols.')).toBe(false);
  });
});

describe('extractDecisionSections', () => {
  const readme = [
    '# @repo/core',
    '',
    'The domain layer. Pure, no I/O.',
    '',
    "## What's in here",
    '',
    '- `decision/` — the Decision model as a zod schema.',
    '- `tenancy/` — Org/Repo/User types.',
    '',
    '## Rules',
    '',
    '- No imports of `pg`, `openai`, `fs`. If you reach for I/O, it belongs in `db`.',
    '- Schemas are the source of truth. Add a zod schema, infer the type from it.',
    '',
    '### Exceptions',
    '',
    '- Test helpers may import `node:fs`.',
    '',
    '## Dev',
    '',
    '```',
    'pnpm test',
    '```',
  ].join('\n');

  it('keeps only the decision-bearing section', () => {
    const out = extractDecisionSections(readme);
    expect(out).toContain('No imports of `pg`, `openai`, `fs`');
    expect(out).toContain('Schemas are the source of truth');
    // Description and usage are dropped — this is where README noise comes from.
    expect(out).not.toContain("What's in here");
    expect(out).not.toContain('pnpm test');
  });

  it('keeps deeper subsections but stops at the next same-level heading', () => {
    const out = extractDecisionSections(readme);
    expect(out).toContain('### Exceptions');
    expect(out).toContain('Test helpers may import');
    expect(out).not.toContain('## Dev');
  });

  it('returns empty for a document with no decision-bearing section', () => {
    const marketing =
      '# Acme CLI\n\n## The problem\n\nReviewers miss regressions.\n\n## Quick start\n\nDrop the workflow in.';
    expect(extractDecisionSections(marketing)).toBe('');
  });

  it('does not treat an Architecture heading as decision-bearing', () => {
    // Measured: "## Architecture" heads a description of how modules map to
    // each other, which is exactly the implementation-description noise.
    const doc =
      '## Architecture (mirrors the Python modules)\n\n`AgentLoop` mirrors `agent_loop.py`.';
    expect(extractDecisionSections(doc)).toBe('');
  });

  it('matches a heading with trailing words but not an unrelated one', () => {
    expect(extractDecisionSections('## Rules of the road\n\nAlways scope by org.')).toContain(
      'Always scope by org',
    );
    expect(extractDecisionSections('## Ruleset generation\n\nHow rules are built.')).toBe('');
  });
});
