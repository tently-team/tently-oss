/**
 * Stop a model's calls when a job gives up on them. `withJobTimeout` can't
 * cancel the work it abandons, so a timed-out review would otherwise keep
 * calling the model in the background — spend that lands after the attempt was
 * recorded, against a trace nobody reads. Wrapping the model hands every call
 * the job's signal: an in-flight request is aborted, and any later call fails
 * before it reaches the provider.
 */
import { type LanguageModel, wrapLanguageModel } from 'ai';

export function withAbortSignal(model: LanguageModel, signal: AbortSignal): LanguageModel {
  // A bare slug resolves through the global provider; there is nothing to wrap.
  if (typeof model === 'string') return model;
  return wrapLanguageModel({
    model,
    middleware: {
      transformParams: async ({ params }) => {
        signal.throwIfAborted();
        return {
          ...params,
          abortSignal: params.abortSignal ? AbortSignal.any([params.abortSignal, signal]) : signal,
        };
      },
    },
  });
}
