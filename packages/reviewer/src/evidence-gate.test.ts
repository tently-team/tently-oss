import type { Finding, GrepQuery, ReadRange, WorkspaceReader } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { FakeWorkspace } from './__test-support__/fake-model.js';
import { applyEvidenceGate } from './evidence-gate.js';

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    category: 'REGRESSION',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'buildRouter breaks after loadConfig signature change',
    body: 'buildRouter calls loadConfig(a) but the new signature requires (a, b).',
    location: { path: 'pkg/router.ts', line: 5 },
    impactedSymbolUids: [],
    evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
    ...overrides,
  };
}

/** A `WorkspaceReader` whose `readFile` always throws, for the defensive-read case. */
class ThrowingWorkspace implements WorkspaceReader {
  async readFile(_path: string, _range?: ReadRange): Promise<string> {
    throw new Error('boom: workspace unavailable');
  }
  async grep(_query: GrepQuery) {
    return [];
  }
}

describe('applyEvidenceGate', () => {
  it('keeps a finding whose quote is in the window, with evidence intact and no event', async () => {
    const workspace = new FakeWorkspace({
      'pkg/router.ts': 'function buildRouter() {\n  loadConfig(a);\n}\n',
    });
    const finding = makeFinding();

    const result = await applyEvidenceGate([finding], { workspace });

    expect(result.findings).toEqual([finding]);
    expect(result.events).toEqual([]);
  });

  it('drops a finding whose quote is fabricated (not in the file)', async () => {
    const workspace = new FakeWorkspace({
      'pkg/router.ts': 'function buildRouter() {\n  somethingElse();\n}\n',
    });
    const finding = makeFinding();

    const result = await applyEvidenceGate([finding], { workspace });

    expect(result.findings).toEqual([]);
    expect(result.events).toEqual([{ type: 'evidence_gate_failed' }]);
  });

  it('narrows evidence to the real entry when one of two is fabricated', async () => {
    const workspace = new FakeWorkspace({
      'pkg/router.ts': 'function buildRouter() {\n  loadConfig(a);\n}\n',
    });
    const finding = makeFinding({
      evidence: [
        { path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' },
        { path: 'pkg/router.ts', startLine: 5, quote: 'thisWasNeverThere()' },
      ],
    });

    const result = await applyEvidenceGate([finding], { workspace });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.evidence).toEqual([
      { path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' },
    ]);
    expect(result.events).toEqual([]);
  });

  it('drops a finding whose workspace.readFile throws for its path', async () => {
    const finding = makeFinding();

    const result = await applyEvidenceGate([finding], { workspace: new ThrowingWorkspace() });

    expect(result.findings).toEqual([]);
    expect(result.events).toEqual([{ type: 'evidence_gate_failed' }]);
  });
});
