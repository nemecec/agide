import { expect, it } from 'vitest';
import { callerTitleSource } from './titleSource';

it('takes the title source from the caller and tool set', () => {
  expect(callerTitleSource({ kind: 'ui' }), 'UI source').toBe('user');
  for (const kind of ['mcp', 'session'] as const) {
    expect(callerTitleSource({ kind }), 'ordinary caller source').toBe('agent');
    expect(callerTitleSource({ kind, toolSet: 'assistant' }), 'assistant source').toBe('assistant');
    expect(callerTitleSource({ kind, toolSet: 'worker' }), 'worker source').toBe('agent');
  }
});
