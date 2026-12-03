/**
 * Tool protocol — a TypeScript mirror of the original Python reviewer's `tools/base.py`
 * (`Tool` + `ToolResult`). A tool exposes `name`/`description`/`inputSchema` (fed
 * into the model's tool definition) and an `invoke` the hand-rolled `AgentLoop`
 * calls when the model emits a matching tool call. `invoke` is async here (the
 * Python version was sync) because the adapters behind these tools do I/O.
 */

/** JSON Schema object describing a tool's parameters (what the model sees). */
export type JsonSchema = Record<string, unknown>;

/**
 * Structured outcome of invoking a tool — mirrors the Python reviewer's `ToolResult`.
 * `error` is non-null when the tool failed gracefully; the loop feeds either
 * `{ summary, data }` or `{ summary, error }` back to the model.
 */
export interface ToolResult {
  /** Machine-readable payload (JSON-serializable) for the tool-result message. */
  data: Record<string, unknown>;
  /** One-line, human/LLM-readable description of what happened. */
  summary: string;
  /** Non-null when invocation failed gracefully. */
  error?: string | null;
}

/** Build a successful {@link ToolResult}. */
export function ok(summary: string, data: Record<string, unknown> = {}): ToolResult {
  return { data, summary, error: null };
}

/** Build a failed {@link ToolResult} (graceful error fed back to the model). */
export function err(summary: string, error: string): ToolResult {
  return { data: {}, summary, error };
}

/** True when a result succeeded — mirrors `ToolResult.succeeded`. */
export function succeeded(result: ToolResult): boolean {
  return result.error == null;
}

/**
 * A capability the agent can invoke. Mirrors the Python `Tool` protocol: the
 * loop reads `name`/`description`/`inputSchema` to build the model-facing tool
 * definition and calls `invoke(args)` when the model requests it.
 */
export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  invoke(args: Record<string, unknown>): Promise<ToolResult>;
}
