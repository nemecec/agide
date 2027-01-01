import { describe, expect, it } from 'vitest';
import { cliResultOf, stoppedAtBudget } from './cliResult';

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

describe('stoppedAtBudget', () => {
  const budget = JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true });

  it('reads the envelope that the error of an exit status carries', () => {
    expect(stoppedAtBudget(Object.assign(new Error('exit'), { code: 1, stdout: budget })), 'status 1 with the budget envelope').toBe(true);
  });

  it.each([
    ['another error envelope', { code: 1, stdout: JSON.stringify({ subtype: 'error_during_execution', is_error: true }) }],
    ['output that is not JSON', { code: 1, stdout: budget.slice(0, -1) }],
    ['no output', { code: 1 }],
    ['a cancelled run', { code: 'ABORT_ERR', stdout: budget }],
    ['a run over its time limit', { killed: true, stdout: budget }],
  ])('is false for %s', (_name, extra) => {
    expect(stoppedAtBudget(Object.assign(new Error('exit'), extra)), 'no stop at the budget').toBe(false);
  });

  it('is false for a reason that is no object', () => {
    expect([undefined, null, 'text'].map(stoppedAtBudget), 'nothing to read').toEqual([false, false, false]);
  });
});
