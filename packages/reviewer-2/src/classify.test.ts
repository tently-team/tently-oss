import { describe, expect, it } from 'vitest';
import { makeModel, textTurn } from './__test-support__/fake-model.js';
import { classifyMention } from './classify.js';

const model = (out: string) => makeModel([textTurn(out)]).model;

describe('classifyMention', () => {
  it('returns ignore for a bare mention without asking the model', async () => {
    // A model that would throw if called — proving the empty short-circuit.
    const exploding = makeModel([]).model;
    expect(await classifyMention(exploding, '   ')).toBe('ignore');
  });

  it('maps the model word to an intent', async () => {
    expect(await classifyMention(model('review'), 'take another look')).toBe('review');
    expect(await classifyMention(model('answer'), 'why did you flag this?')).toBe('answer');
    expect(await classifyMention(model('ignore'), 'thanks!')).toBe('ignore');
  });

  it('parses the intent out of a noisier reply', async () => {
    expect(await classifyMention(model('This is a review request.'), 'x')).toBe('review');
  });

  it('falls back to answer when the reply is unparseable', async () => {
    expect(await classifyMention(model('¯\\_(ツ)_/¯'), 'hmm @tently')).toBe('answer');
  });
});
