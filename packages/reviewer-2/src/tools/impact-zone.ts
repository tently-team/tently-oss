/**
 * ImpactZoneTool — exposes the code graph's blast-radius query as a tool. Mirrors
 * the original Python reviewer's `tools/impact_zone.py`: given changed paths, return the
 * affected nodes and their immediate call-graph neighbors, so the agent can gauge
 * the structural reach of a change before reasoning about contradictions.
 */

import type { CodeGraphPort } from '../ports.js';
import type { ReviewContext } from '../review-context.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './base.js';

export class ImpactZoneTool implements Tool {
  readonly name = 'query_impact_zone';
  readonly description =
    'Find the code a change can affect. Given file paths from the diff, returns the ' +
    'symbols in those files that the diff changed (`changed`) and the code that calls, ' +
    'imports or otherwise depends on them (`neighbors`, each with its file, its depth ' +
    'in graph hops and the edge kind), out to `hops` hops. For a path outside the diff, ' +
    '`changed` holds the symbols declared in that file. The result names callers but ' +
    'does not include their code; read a caller to judge it. The graph can miss callers ' +
    '(dynamic dispatch, calls built from strings, config), so an empty result is not ' +
    'proof that nothing depends on the change. Very large diffs are cut to 40 files and ' +
    '40 changed symbols.';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Repo-relative file paths from the diff.',
      },
      hops: {
        type: 'integer',
        description: 'Graph hops to include as neighbors (0 to 3).',
        default: 1,
        minimum: 0,
        maximum: 3,
      },
    },
    required: ['paths'],
  };

  constructor(
    private readonly graph: CodeGraphPort,
    private readonly context?: ReviewContext,
  ) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const paths = Array.isArray(args.paths)
      ? args.paths.filter((p): p is string => typeof p === 'string')
      : [];
    if (paths.length === 0)
      return err('missing paths', 'query_impact_zone requires at least one path');
    const hops =
      typeof args.hops === 'number' ? Math.max(0, Math.min(3, Math.floor(args.hops))) : 1;

    try {
      const zone = await this.graph.impactZone(paths, hops);
      this.context?.addZone(zone, false);
      return ok(
        `${zone.changed.length} changed + ${zone.neighbors.length} neighbor node(s) across ${zone.fileCount} file(s)`,
        {
          changed: zone.changed,
          neighbors: zone.neighbors,
          file_count: zone.fileCount,
        },
      );
    } catch (error) {
      return err('impact zone query failed', (error as Error).message);
    }
  }
}
