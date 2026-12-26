import { CommandError } from '../../../core/commands/types';
import { NOTE_COMMANDS } from '../../../core/notes/commands';
import { DEFAULT_NOTES_SETTINGS } from '../../../core/notes/settings';
import type { Note, NoteChange, NoteService } from '../../../core/notes/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';

type Handler = (input: unknown, ctx: { caller: { kind: 'ui' } }) => Promise<unknown> | unknown;
type NoteServiceInUse = Pick<NoteService, 'create' | 'get' | 'read' | 'change'>;

interface CoreModules {
  readonly InMemoryNoteFiles: new (files: readonly unknown[]) => unknown;
  readonly InMemoryNoteService: new (deps: Record<string, unknown>) => NoteServiceInUse;
  readonly InMemoryTreeService: new () => { createFolder(input: { title: string; titleSource: 'user' }): { id: string }; createLeaf(input: { titleSource: 'user'; title: string; parentId: string; surfaceType: string; surfaceId: string }): { id: string } };
  readonly createNoteHandlers: (deps: Record<string, unknown>) => Record<string, Handler | undefined>;
}

/**
 * The core services import Node modules, which the type program of the renderer does not know (and must not: the renderer has no
 * Node at run time). The glob hands them to the test at run time and the program never follows them; `CoreModules` states the
 * little this file uses of them.
 */
const LOADED = import.meta.glob<Record<string, unknown>>(
  [
    '../../../core/notes/InMemoryNoteFiles.ts',
    '../../../core/notes/InMemoryNoteService.ts',
    '../../../core/notes/createNoteHandlers.ts',
    '../../../core/tree/InMemoryTreeService.ts',
  ],
  { eager: true },
);
const CORE = Object.assign({}, ...Object.values(LOADED)) as CoreModules;

/**
 * `window.api` for the note panes that answers with the real note handlers over the in-memory note service, called as the UI calls
 * them. The shapes the views read are the shapes the handlers send, and not what a scripted fake assumes of them. Only what an agent
 * path needs (the access broker, the inbox, the task command) is a stand-in. Test support only.
 */
export interface RealNoteApi {
  readonly fake: FakeApi;
  readonly notes: NoteServiceInUse;
  readonly note: Note;
  /** An agent appends or edits the note under `apply`, as a session with a grant does. */
  agentChange(change: NoteChange): Promise<void>;
  /** An agent's change waits as a proposal; the id of the proposal. */
  agentPropose(change: NoteChange): Promise<string>;
}

export function installRealNoteApi(initial: { readonly text?: string; readonly title?: string } = {}): RealNoteApi {
  const tree = new CORE.InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  tree.createLeaf({ titleSource: 'user', title: 'Agent', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const notes = new CORE.InMemoryNoteService({ tree, settings: () => ({ ...DEFAULT_NOTES_SETTINGS }), files: new CORE.InMemoryNoteFiles([]) });
  const note = notes.create({ folderId: folder.id, title: initial.title ?? 'Plan', body: initial.text ?? '' }, { kind: 'ui' });
  const stand = <T>(parts: Record<string, unknown>): T => parts as T;
  const handlers = CORE.createNoteHandlers({
    notes,
    tree,
    inbox: stand({}),
    commands: stand({}),
    access: stand({ settleRequests: async () => undefined }),
    broker: stand({}),
    log: () => undefined,
    dialogs: () => undefined,
    notesDir: '/notes',
  });
  const responders: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const id of Object.keys(NOTE_COMMANDS)) {
    const handler = handlers[id];
    if (handler === undefined) continue;
    responders[id] = async (input) => {
      try {
        return await handler(input, { caller: { kind: 'ui' } });
      } catch (error) {
        if (error instanceof CommandError) return { ok: false, error: { code: error.code, message: error.message } };
        throw error;
      }
    };
  }
  const fake = installFakeApi(responders);
  return {
    fake,
    notes,
    note,
    async agentChange(change) {
      await notes.change(note.id, change, { kind: 'agent', sessionId: 's1', folderId: folder.id }, 'apply', { readGranted: true });
      const current = notes.get(note.id) as Note;
      fake.emit({ type: 'note.changed', noteId: note.id, revision: current.revision, by: 'agent' });
    },
    async agentPropose(change) {
      const result = await notes.change(note.id, change, { kind: 'agent', sessionId: 's1', folderId: folder.id }, 'propose', { readGranted: true });
      return result.proposalId;
    },
  };
}
