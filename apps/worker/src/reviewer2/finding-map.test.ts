import type { Finding } from '@repo/reviewer-2';
import { describe, expect, it } from 'vitest';
import { mapFindingToCore } from './finding-map.js';

const base: Finding = {
  category: 'DRIFT',
  decisionId: '11111111-1111-4111-8111-111111111111',
  decisionTitle: 'Internal APIs require a signed admin session',
  decisionSource: '',
  impactedSymbols: [],
  severity: 'high',
  confidence: 0.8,
  explanation: 'The scope check is not a session guard.',
  quotedDiff: 'const scope = new URL(request.url).searchParams.get("scope");',
  quotedDecision: 'internal APIs must enforce signed admin sessions',
};

// Two files: an unrelated one with only context lines, and the actually-changed
// route whose ADDED line matches the quoted diff.
const DIFF = [
  'diff --git a/src/app/accounts/page.tsx b/src/app/accounts/page.tsx',
  '--- a/src/app/accounts/page.tsx',
  '+++ b/src/app/accounts/page.tsx',
  '@@ -9,3 +9,3 @@',
  ' export default function Page() {',
  '   return <div>accounts</div>;',
  ' }',
  'diff --git a/src/app/api/dashboard/route.ts b/src/app/api/dashboard/route.ts',
  '--- a/src/app/api/dashboard/route.ts',
  '+++ b/src/app/api/dashboard/route.ts',
  '@@ -3,1 +3,3 @@',
  ' export async function GET(request: Request) {',
  '+  const scope = new URL(request.url).searchParams.get("scope");',
  '+  if (!scope) return Response.json({ error: "scope is required" }, { status: 400 });',
].join('\n');

describe('mapFindingToCore', () => {
  it('anchors to the file whose ADDED line matches the quoted diff', () => {
    const core = mapFindingToCore(base, { rawDiff: DIFF });
    expect(core).not.toBeNull();
    expect(core?.location.path).toBe('src/app/api/dashboard/route.ts');
    expect(core?.category).toBe('DRIFT');
    expect(core?.decisionId).toBe(base.decisionId);
  });

  it('does not anchor to an unrelated file that only shares context', () => {
    const core = mapFindingToCore(base, { rawDiff: DIFF });
    expect(core?.location.path).not.toBe('src/app/accounts/page.tsx');
  });

  it('maps a REGRESSION finding (no decision) with impacted symbols', () => {
    const regression: Finding = {
      category: 'REGRESSION',
      impactedSymbols: ['CampaignsPage'],
      severity: 'high',
      confidence: 0.8,
      explanation: 'The campaigns page calls /api/dashboard without the now-required scope param.',
      quotedDiff:
        'if (!scope) return Response.json({ error: "scope is required" }, { status: 400 });',
      quotedDecision: '',
    };
    const core = mapFindingToCore(regression, { rawDiff: DIFF });
    expect(core).not.toBeNull();
    expect(core?.category).toBe('REGRESSION');
    expect(core?.decisionId).toBeUndefined();
    expect(core?.impactedSymbolUids).toEqual(['CampaignsPage']);
    expect(core?.location.path).toBe('src/app/api/dashboard/route.ts');
    expect((core?.title.length ?? 0) > 0).toBe(true);
  });

  it('posts a possible regression as an INFO note, never an alarm', () => {
    const regression: Finding = {
      ...base,
      category: 'REGRESSION',
      decisionId: undefined,
      decisionTitle: undefined,
      quotedDecision: '',
      impactedSymbols: ['GET'],
      severity: 'high',
      confidence: 0.35,
      explanation: 'A request without scope now gets a 400.',
      possible: true,
    };
    const core = mapFindingToCore(regression, { rawDiff: DIFF });
    expect(core?.severity).toBe('INFO');
    expect(core?.body.startsWith('**Possible regression, not confirmed.**')).toBe(true);
    expect(core?.body).toContain('A request without scope now gets a 400.');

    const confirmed = mapFindingToCore({ ...regression, possible: undefined }, { rawDiff: DIFF });
    expect(confirmed?.severity).toBe('HIGH');
  });
});
