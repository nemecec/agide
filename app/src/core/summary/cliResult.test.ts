import { describe, expect, it } from 'vitest';
import { cliResultOf } from './cliResult';

describe('cliResultOf', () => {
  it('reads the result text of a successful run', () => {
    expect(cliResultOf(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Hello.' })), 'the text').toEqual({ kind: 'text', text: 'Hello.' });
  });

  it('tells a stop at the budget', () => {
    expect(cliResultOf(JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true })), 'the budget').toEqual({ kind: 'budget' });
  });

  it('tells an error run and a result that is not text', () => {
    expect(cliResultOf(JSON.stringify({ is_error: true, result: 'API error' })), 'is_error').toEqual({ kind: 'error' });
    expect(cliResultOf(JSON.stringify({ result: 42 })), 'a result that is no string').toEqual({ kind: 'error' });
    expect(cliResultOf('null'), 'JSON that is no object').toEqual({ kind: 'error' });
  });

  it('tells output that is not JSON', () => {
    expect(cliResultOf('not json'), 'plain text').toEqual({ kind: 'unreadable' });
    expect(cliResultOf(''), 'no output').toEqual({ kind: 'unreadable' });
  });
});
