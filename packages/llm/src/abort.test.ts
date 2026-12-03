import { type LanguageModel, generateText } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { withAbortSignal } from './abort.js';
import { noopLanguageModel } from './model.js';

/** A no-op model that records the abort signal each call was handed. */
function spyModel() {
  const base = noopLanguageModel('spy') as unknown as {
    doGenerate: (options: { abortSignal?: AbortSignal }) => Promise<unknown>;
  };
  const seen: Array<AbortSignal | undefined> = [];
  const doGenerate = vi.fn(async (options: { abortSignal?: AbortSignal }) => {
    seen.push(options.abortSignal);
    return base.doGenerate(options);
  });
  return { model: { ...base, doGenerate } as unknown as LanguageModel, doGenerate, seen };
}

describe('withAbortSignal', () => {
  it('hands every call the job signal, combined with the caller’s own', async () => {
    const { model, seen } = spyModel();
    const job = new AbortController();
    const caller = new AbortController();
    await generateText({
      model: withAbortSignal(model, job.signal),
      prompt: 'hi',
      abortSignal: caller.signal,
    });
    expect(seen[0]?.aborted).toBe(false);
    job.abort(new Error('timed out'));
    expect(seen[0]?.aborted).toBe(true);
  });

  it('fails a call made after the job gave up, without reaching the model', async () => {
    const { model, doGenerate } = spyModel();
    const job = new AbortController();
    job.abort(new Error('timed out'));
    await expect(
      generateText({ model: withAbortSignal(model, job.signal), prompt: 'hi', maxRetries: 0 }),
    ).rejects.toThrow('timed out');
    expect(doGenerate).not.toHaveBeenCalled();
  });
});
