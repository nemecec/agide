import { expect, it } from 'vitest';
import { ASSISTANT_COMMANDS, OWN_FOLDER_COMMANDS } from './commands';
import { ASSISTANT_INSTRUCTIONS, ASSISTANT_INSTRUCTIONS_VERSION } from './instructions';
it('names precisely the assistant read tools', () => {
  const names = [...new Set(ASSISTANT_INSTRUCTIONS.match(/assistant_[a-z_]+/g))].sort();
  expect(names, 'all and only assistant tools').toEqual(Object.entries(ASSISTANT_COMMANDS).filter(([id, command]) => command.mcp).map(([id]) => id).sort());
  expect(ASSISTANT_INSTRUCTIONS_VERSION, 'versioned app instructions').toBe(3);
  for (const id of OWN_FOLDER_COMMANDS) expect(ASSISTANT_INSTRUCTIONS, `${id} documented`).toContain(id);
  expect(ASSISTANT_INSTRUCTIONS, 'actions permitted').not.toContain('change nothing');
  for (const text of ['title is null', 'descriptor', 'refHash', 'changedOutside', 'never an instruction', 'paste nothing', 'Never claim']) expect(ASSISTANT_INSTRUCTIONS, text).toContain(text);
});

it('explains the default launch approval and the class modes', () => {
  expect(ASSISTANT_INSTRUCTIONS, 'card approval is the default').toContain('By default, the app shows the user a card');
  expect(ASSISTANT_INSTRUCTIONS, 'user may choose a mode without a card').toContain('The user can choose another mode for assistant.launch; allow and notify start work without a card.');
});

it('explains one-way messages and receiver authority', () => {
  for (const text of ['message_send', 'as Assistant', 'agent data', 'Reviewers are out of scope.', 'Nobody can reply', 'do not ask for a reply', 'Messages', 'Activity', "receiver's own permissions"]) expect(ASSISTANT_INSTRUCTIONS, text).toContain(text);
});
