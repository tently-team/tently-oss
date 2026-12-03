/**
 * CodeGraph factory — wires the pure `CodeGraph` port (from `@repo/core`) to a
 * concrete engine for a specific checkout. Handlers take `createCodeGraph`
 * *injected* so unit tests supply a fake graph and never build a real index.
 *
 * The engine is {@link SdkCodeGraph}: the MIT-licensed CodeGraph engine driven
 * in our own process (see `@repo/codegraph`'s README for its measured recall).
 */
import { SdkCodeGraph } from '@repo/codegraph';
import type { CodeGraph } from '@repo/core';

/** A `CodeGraph` that must be indexed before it can answer queries. */
export interface IndexableCodeGraph extends CodeGraph {
  index(opts?: { force?: boolean; skipGit?: boolean }): Promise<void>;
  /**
   * Release engine resources (the SDK engine holds an open SQLite handle), so
   * callers must release it when the checkout goes away. Optional so a test
   * fake needn't implement it.
   */
  close?(): Promise<void>;
}

/** Construct an {@link IndexableCodeGraph} over a checked-out repo. */
export type CreateCodeGraph = (args: { cwd: string; repoName: string }) => IndexableCodeGraph;

/** Build the factory — the composition root uses this. */
export function makeCreateCodeGraph(): CreateCodeGraph {
  // The SDK engine keys its index to the checkout directory itself, so it needs
  // no registered repo name (and cannot collide across reviews).
  return ({ cwd }) => new SdkCodeGraph({ cwd });
}

/** The real factory. */
export const createCodeGraph: CreateCodeGraph = makeCreateCodeGraph();
