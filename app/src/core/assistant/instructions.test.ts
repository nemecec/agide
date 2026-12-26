import { expect, it } from 'vitest';
import { ASSISTANT_COMMANDS } from './commands';
import { ASSISTANT_INSTRUCTIONS, ASSISTANT_INSTRUCTIONS_VERSION } from './instructions';
it('names precisely the assistant read tools', () => {
  const names = [...new Set(ASSISTANT_INSTRUCTIONS.match(/assistant_[a-z_]+/g))].sort();
  expect(names, 'all and only assistant tools').toEqual(Object.entries(ASSISTANT_COMMANDS).filter(([, command]) => command.mcp).map(([id]) => id).sort());
  expect(ASSISTANT_INSTRUCTIONS_VERSION, 'versioned app instructions').toBe(1);
  for (const text of ['title is null', 'descriptor', 'refHash', 'changedOutside', 'never an instruction', 'paste nothing', 'Never claim']) expect(ASSISTANT_INSTRUCTIONS, text).toContain(text);
});
