import { describe, expect, it } from 'vitest';
import { NOTE_COMMAND_INPUTS } from './commands';

describe('the inputs of the note commands that the editor and the merge view send', () => {
  const preview = NOTE_COMMAND_INPUTS.note_proposal_preview;

  it('takes the ids of the pending proposals to apply in order, from one to twenty', () => {
    expect(preview.safeParse({ proposalIds: ['p1'] }).success, 'one id').toBe(true);
    expect(preview.safeParse({ proposalIds: Array.from({ length: 20 }, (_, n) => `p${String(n)}`) }).success, 'twenty ids').toBe(true);
    expect(preview.safeParse({ proposalIds: [] }).success, 'no id').toBe(false);
    expect(preview.safeParse({ proposalIds: Array.from({ length: 21 }, (_, n) => `p${String(n)}`) }).success, 'twenty-one ids').toBe(false);
    expect(preview.safeParse({ proposalId: 'p1' }).success, 'the single id of the first draft').toBe(false);
  });

  it('takes only a note id for the locate and reveal commands, so a path never comes from the renderer', () => {
    for (const input of [NOTE_COMMAND_INPUTS.note_locate, NOTE_COMMAND_INPUTS.note_reveal]) {
      expect(input.safeParse({ noteId: 'n1' }).success, 'a note id').toBe(true);
      expect(input.safeParse({ noteId: 'n1', path: '/tmp/x' }).success, 'a path').toBe(false);
    }
  });
});
