import { describe, expect, it } from 'vitest';
import { makeModel, textTurn, toolTurn } from './__test-support__/fake-model.js';
import { AgentLoop } from './agent-loop.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './tools/base.js';

/** A trivial fake tool that records its invocations, for observing dispatch. */
class SpyTool implements Tool {
  readonly calls: Record<string, unknown>[] = [];
  constructor(
    readonly name: string,
    private readonly result: (args: Record<string, unknown>) => ToolResult,
    readonly description = `spy tool ${name}`,
  ) {}
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: { value: { type: 'string' } },
  };
  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    this.calls.push(args);
    return this.result(args);
  }
}

describe('AgentLoop', () => {
  it('dispatches a tool call, feeds the result back, and returns the final text', async () => {
    const echo = new SpyTool('echo', (args) => ok('echoed', { got: args.value }));
    const { model, calls } = makeModel([toolTurn('echo', { value: 'hi' }), textTurn('All done.')]);

    const result = await new AgentLoop({ model, tools: [echo], system: 'sys' }).run('go');

    expect(echo.calls).toEqual([{ value: 'hi' }]);
    expect(result.finalText).toBe('All done.');
    expect(result.iterations).toBe(2);
    expect(result.toolCallsMade).toBe(1);
    expect(result.toolCallsByName).toEqual({ echo: 1 });
    expect(result.terminatedByMaxIter).toBe(false);
    // The system prompt and user message reached the model.
    expect(JSON.stringify(calls[0].prompt)).toContain('go');
  });

  it('sums token usage across steps', async () => {
    const echo = new SpyTool('echo', () => ok('echoed'));
    const { model } = makeModel([
      toolTurn('echo', { value: 'a' }, { usage: { inputTokens: 10, outputTokens: 3 } }),
      textTurn('done', { inputTokens: 7, outputTokens: 5 }),
    ]);

    const result = await new AgentLoop({ model, tools: [echo] }).run('go');

    expect(result.totalInputTokens).toBe(17);
    expect(result.totalOutputTokens).toBe(8);
  });

  it('stops at maxIterations and reports terminatedByMaxIter when the model keeps calling tools', async () => {
    const echo = new SpyTool('echo', () => ok('again'));
    // More tool-call turns than the cap → the loop always wants another call.
    const script = Array.from({ length: 6 }, () => toolTurn('echo', { value: 'x' }));
    const { model } = makeModel(script);

    const result = await new AgentLoop({ model, tools: [echo], maxIterations: 3 }).run('go');

    expect(result.iterations).toBe(3);
    expect(result.terminatedByMaxIter).toBe(true);
  });

  it('after the cap, appends the wrap-up message and lets the model report before stopping', async () => {
    const echo = new SpyTool('echo', () => ok('again'));
    const report = new SpyTool('report', () => ok('recorded'));
    const { model, calls } = makeModel([
      toolTurn('echo', { value: 'x' }),
      toolTurn('echo', { value: 'y' }),
      toolTurn('report', { value: 'the regression' }),
      textTurn('Reported one regression.'),
    ]);

    const result = await new AgentLoop({
      model,
      tools: [echo, report],
      maxIterations: 2,
      wrapUp: 'Out of steps: report what you found.',
    }).run('go');

    expect(report.calls).toEqual([{ value: 'the regression' }]);
    expect(result.terminatedByMaxIter).toBe(true);
    expect(result.iterations).toBe(4);
    expect(result.finalText).toBe('Reported one regression.');
    // Appended after the whole history (both earlier tool calls), never edited into
    // the system prompt.
    const wrapUpPrompt = JSON.stringify(calls[2].prompt);
    expect(wrapUpPrompt).toContain('"value":"x"');
    expect(wrapUpPrompt).toContain('"value":"y"');
    expect(wrapUpPrompt).toContain('Out of steps: report what you found.');
    expect(wrapUpPrompt.indexOf('go')).toBeLessThan(wrapUpPrompt.indexOf('Out of steps'));
    expect(JSON.stringify(calls[0].prompt)).not.toContain('Out of steps');
  });

  it('once the model concludes, appends the finishing check and lets it act before stopping', async () => {
    const echo = new SpyTool('echo', () => ok('echoed'));
    const report = new SpyTool('report', () => ok('recorded'));
    const { model, calls } = makeModel([
      toolTurn('echo', { value: 'x' }),
      textTurn('Nothing to report.'),
      toolTurn('report', { value: 'the drift' }),
      textTurn('Reported one drift.'),
    ]);

    const result = await new AgentLoop({
      model,
      tools: [echo, report],
      beforeFinish: 'Check the decisions again.',
    }).run('go');

    expect(report.calls).toEqual([{ value: 'the drift' }]);
    expect(result.terminatedByMaxIter).toBe(false);
    expect(result.iterations).toBe(4);
    expect(result.finalText).toBe('Reported one drift.');
    // Appended after the whole history, never edited into earlier messages.
    const checkPrompt = JSON.stringify(calls[2].prompt);
    expect(checkPrompt).toContain('Nothing to report.');
    expect(checkPrompt.indexOf('Nothing to report.')).toBeLessThan(
      checkPrompt.indexOf('Check the decisions again.'),
    );
    expect(JSON.stringify(calls[1].prompt)).not.toContain('Check the decisions again.');
  });

  it('keeps the earlier summary when the check turn adds nothing', async () => {
    const echo = new SpyTool('echo', () => ok('echoed'));
    const { model } = makeModel([textTurn('All judged.')]);
    const result = await new AgentLoop({
      model,
      tools: [echo],
      beforeFinish: 'Check the decisions again.',
    }).run('go');
    expect(result.finalText).toBe('All judged.');
  });

  it('after the cap, the finishing check rides along with the wrap-up', async () => {
    const echo = new SpyTool('echo', () => ok('again'));
    const { model, calls } = makeModel([
      toolTurn('echo', { value: 'x' }),
      toolTurn('echo', { value: 'y' }),
      textTurn('Done.'),
    ]);
    await new AgentLoop({
      model,
      tools: [echo],
      maxIterations: 2,
      wrapUp: 'Out of steps.',
      beforeFinish: 'Check the decisions again.',
    }).run('go');
    const last = JSON.stringify(calls[2].prompt);
    expect(last).toContain('Out of steps.');
    expect(last).toContain('Check the decisions again.');
    expect(calls).toHaveLength(3);
  });

  it('does not throw when a tool invoke throws — the loop completes on a later text turn', async () => {
    const boom = new SpyTool('boom', () => {
      throw new Error('kaboom');
    });
    const { model } = makeModel([toolTurn('boom', { value: 'x' }), textTurn('recovered')]);

    const result = await new AgentLoop({ model, tools: [boom] }).run('go');

    expect(boom.calls).toHaveLength(1);
    expect(result.finalText).toBe('recovered');
    expect(result.terminatedByMaxIter).toBe(false);
  });

  it('treats a graceful err() result as a normal turn and continues', async () => {
    const failing = new SpyTool('failing', () => err('nope', 'bad input'));
    const { model } = makeModel([toolTurn('failing', { value: 'x' }), textTurn('carried on')]);

    const result = await new AgentLoop({ model, tools: [failing] }).run('go');

    expect(failing.calls).toHaveLength(1);
    expect(result.finalText).toBe('carried on');
    expect(result.toolCallsByName).toEqual({ failing: 1 });
  });

  it('rejects construction with no tools', () => {
    const { model } = makeModel([]);
    expect(() => new AgentLoop({ model, tools: [] })).toThrow();
  });
});
