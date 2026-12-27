import { PROPOSAL_COMMANDS } from '../proposals/commands';
import { expect, it } from 'vitest';
import { ASSISTANT_COMMANDS, OWN_FOLDER_COMMANDS } from './commands';
import { ASSISTANT_INSTRUCTIONS, ASSISTANT_INSTRUCTIONS_VERSION } from './instructions';
it('names precisely the assistant read tools', () => {
  const names = [...new Set(ASSISTANT_INSTRUCTIONS.match(/assistant_[a-z_]+/g))].sort();
  expect(names, 'all and only assistant tools').toEqual(Object.entries({ ...ASSISTANT_COMMANDS, ...PROPOSAL_COMMANDS }).filter(([id, command]) => command.mcp && id.startsWith('assistant_')).map(([id]) => id).sort());
  expect(ASSISTANT_INSTRUCTIONS_VERSION, 'versioned app instructions').toBe(7);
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

it('names the reader and proposal reads', () => {
  for (const name of ['reader_start', 'reader_result', 'proposal_result']) expect(ASSISTANT_INSTRUCTIONS, name).toContain(name);
});

it('explains changed launch conditions and supported reader sources', () => {
  expect(ASSISTANT_INSTRUCTIONS, 'launch refusal covers changing conditions').toContain('approval is missing, launches are denied, or the folder, mode or session changed');
  expect(ASSISTANT_INSTRUCTIONS, 'card revision includes permission mode').toContain('tree or permission mode changed');
  expect(ASSISTANT_INSTRUCTIONS, 'reader offers supported sources').toContain('When a pull request, a page or another session matters, offer a reader');
});

it('explains cleanup approval', () => {
  for (const text of ['janitor_rule_propose', 'janitor_rules', 'every cleanup asks the user with a card of its own']) expect(ASSISTANT_INSTRUCTIONS, text).toContain(text);
});
