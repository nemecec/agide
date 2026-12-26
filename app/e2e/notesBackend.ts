import { randomBytes, randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { CommandErrorCode, CommandResult } from '../src/core/commands/types';
import { MountError, type MountService } from '../src/core/mounts/types';
import { InMemoryMountFs } from '../src/core/mounts/InMemoryMountFs';
import { InMemoryMountService } from '../src/core/mounts/InMemoryMountService';
import { InMemoryNoteFiles } from '../src/core/notes/InMemoryNoteFiles';
import { InMemoryNoteService } from '../src/core/notes/InMemoryNoteService';
import { DEFAULT_NOTES_SETTINGS, type NotesSettings } from '../src/core/notes/settings';
import { NoteError, type NoteService } from '../src/core/notes/types';
import { TreeError, type TreeNode } from '../src/core/tree/types';
import { InMemoryTreeService } from '../src/core/tree/InMemoryTreeService';
import { createQuietDialogs, type QuietDialogsState } from '../src/main/dialogHook';

/**
 * The notes and mounts services of 0044 on their in-memory implementations, for the end-to-end tests of the note pane and the mount
 * rows: the real services with their rules over an in-memory file system, and handlers for the commands that the panes call. The
 * services run in the test process and the page reaches them through `window.__agideApi` (see `renderer/api.ts`), as for the review
 * and the file pane; the real handlers of w-notes and w-mounts replace these when i-notes runs the specs against the real app.
 *
 * The tree of the window is the real one. The backend keeps a mirror tree with the same node ids: a folder, a rename and a removal
 * that the window makes are copied into it, and a note or mount leaf is created in the window first and then in the mirror under the
 * same ids, so the services find their leaves and the tree pane shows them. The dialogs are the quiet dialogs of `main/dialogHook.ts`:
 * a test pushes the path the next dialog answers with into `dialogs.state.answers`, as it does through `__agideDialogs` in the app.
 */
export interface NotesBackend {
  readonly notes: NoteService;
  readonly mounts: MountService;
  readonly fs: InMemoryMountFs;
  readonly noteFiles: InMemoryNoteFiles;
  readonly tree: InMemoryTreeService;
  /** The settings both services read; a test lowers `suggestFileAtChars` or the watch limit. */
  readonly settings: { -readonly [K in keyof NotesSettings]: NotesSettings[K] };
  readonly dialogs: { readonly state: QuietDialogsState };
  /** An absolute path in the in-memory disk of the home of the user. */
  readonly home: string;
  /** The commands the page sent to the backend, in order. */
  readonly calls: { readonly command: string; readonly input: unknown }[];
  invoke(command: string, input: unknown): Promise<CommandResult>;
  /** Another program writes the file of a file note, and the watcher of the note's directory reports it. */
  editNoteFile(noteId: string, text: string): Promise<void>;
  /** Another program creates or changes a file under a mount root, and the watcher of the mount reports it. */
  writeMountFile(mountId: string, path: string, text: string): void;
  /** Another program removes a file or directory under a mount root, and the watcher reports it. */
  removeMountPath(mountId: string, path: string): void;
  /** The watcher tells the window that a directory of a mount changed. */
  announceEntries(mountId: string, directory: string): void;
  /** Where the events of both services and of the fake watcher go; `attachNotesBackend` sets it. */
  onEvent(listener: (event: unknown) => void): void;
  close(): void;
}

const ok = (value: unknown): CommandResult => ({ ok: true, value });
const fail = (code: CommandErrorCode, message: string, reason?: string): CommandResult => ({ ok: false, error: { code, message, ...(reason === undefined ? {} : { details: { reason } }) } });

/** A thrown error of the services as the command that failed would answer it. */
function failure(error: unknown): CommandResult {
  if (error instanceof NoteError) return fail(error.code === 'conflict' || error.code === 'access_needed' ? 'refused' : error.code, error.message);
  if (error instanceof MountError) return fail(error.code === 'conflict' || error.code === 'access_needed' ? 'refused' : error.code, error.message, error.reason);
  if (error instanceof TreeError) return fail(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
  return fail('failed', error instanceof Error ? error.message : String(error));
}

type In = Record<string, unknown>;

export function createNotesBackend(): NotesBackend {
  const treeIds: string[] = [];
  const noteIds: string[] = [];
  const mountIds: string[] = [];
  const tree = new InMemoryTreeService(() => treeIds.shift() ?? randomUUID());
  const settings: NotesBackend['settings'] = { ...DEFAULT_NOTES_SETTINGS };
  const noteFiles = new InMemoryNoteFiles(['/home/ann/.agide']);
  const notes = new InMemoryNoteService({ tree, settings: () => settings, files: noteFiles, newId: () => noteIds.shift() ?? randomUUID() });
  const fs = new InMemoryMountFs();
  fs.dir('/home/ann/.agide');
  const dialogs = createQuietDialogs();
  const mounts = new InMemoryMountService({
    tree,
    fs,
    settings: () => settings.mounts,
    layout: () => ({ home: '/home/ann', protectedPaths: ['/home/ann/.agide'], fileNoteDirs: ['/home/ann/.agide/notes'] }),
    reveal: (realPath) => void dialogs.desktop.revealInFinder(realPath),
    newId: () => mountIds.shift() ?? randomUUID(),
  });
  const calls: NotesBackend['calls'] = [];
  /** How the backend asks the real app for something (the real tree, tasks); `attachNotesBackend` sets it. */
  let app: (command: string, input: unknown) => Promise<CommandResult> = () => Promise.resolve(fail('failed', 'the backend is not attached to a window'));

  const ui = { kind: 'ui' } as const;
  const noteIdOf = (input: In): string => String(input['noteId']);
  const mountIdOf = (input: In): string => String(input['mountId']);

  /** Creates the leaf in the window first, then the service creates the mirror leaf under the same ids. */
  async function inWindow<T>(parentId: string, title: string, surfaceType: 'note' | 'mount', id: string, queueId: (id: string) => void, make: () => T | Promise<T>): Promise<{ readonly node: TreeNode; readonly value: T } | CommandResult> {
    const real = await app('ui_create_leaf', { title, parentId, surfaceType, surfaceId: id });
    if (!real.ok) return real;
    const node = real.value as TreeNode;
    queueId(id);
    treeIds.push(node.id);
    try {
      return { node, value: await make() };
    } catch (error) {
      // The service refused after the window made its leaf: the leaf goes again.
      await app('ui_remove_node', { nodeId: node.id });
      throw error;
    }
  }

  const handlers: Record<string, (input: In) => Promise<CommandResult> | CommandResult> = {
    note_create: async (input) => {
      const folderId = String(input['folderId']);
      const id = randomUUID();
      const made = await inWindow(
        folderId,
        typeof input['title'] === 'string' ? input['title'] : 'Untitled note',
        'note',
        id,
        (value) => noteIds.push(value),
        () => notes.create({ folderId, ...(typeof input['title'] === 'string' ? { title: input['title'] } : {}), ...(typeof input['body'] === 'string' ? { body: input['body'] } : {}) }, ui),
      );
      if ('ok' in made) return made;
      const title = made.value.title;
      if (title !== made.node.title) await app('ui_rename_node', { nodeId: made.node.id, title });
      return ok({ noteId: made.value.id, nodeId: made.node.id, revision: made.value.revision, node: { ...made.node, title } });
    },
    note_get: (input) => {
      const note = notes.get(noteIdOf(input));
      return note === undefined ? fail('not_found', `no note ${noteIdOf(input)}`) : ok(note);
    },
    note_read: (input) => {
      const read = notes.read(noteIdOf(input), { ...(typeof input['maxChars'] === 'number' ? { maxChars: input['maxChars'] } : {}) }, ui);
      const { note } = read;
      // The real handler answers the read result with the note beside it for the UI.
      return ok({ noteId: note.id, title: note.title, format: note.format, storage: note.storage, revision: note.revision, offset: read.offset, totalChars: read.totalChars, truncated: read.truncated, text: read.text, note });
    },
    note_save: async (input) => ok(await notes.save(noteIdOf(input), String(input['text']), Number(input['expectedRevision']))),
    note_proposals: (input) => ok(notes.proposals(noteIdOf(input))),
    note_proposal_preview: (input) => ok(notes.preview(input['proposalIds'] as string[])),
    note_decide_proposal: async (input) => ok(await notes.decide(input['proposalIds'] as string[], input['decision'] as 'accept' | 'reject', Number(input['expectedRevision']))),
    note_save_to_file: async (input) => {
      const note = notes.get(noteIdOf(input));
      const path = await dialogs.desktop.chooseSavePath('/home/ann/.agide/notes', `${note?.title ?? 'note'}.md`);
      return path === undefined ? fail('failed', 'no dialog') : ok(await notes.saveToFile(noteIdOf(input), path, true));
    },
    note_make_inline: async (input) => ok(await notes.makeInline(noteIdOf(input))),
    note_locate: async (input) => {
      const path = await dialogs.desktop.chooseOpenFile();
      return path === undefined ? fail('failed', 'no dialog') : ok(await notes.relocate(noteIdOf(input), path));
    },
    note_reveal: (input) => {
      const file = notes.get(noteIdOf(input))?.file;
      if (file === undefined) return fail('invalid_input', 'an inline note has no file');
      void dialogs.desktop.revealInFinder(file.path);
      return ok({});
    },
    note_reload_from_disk: async (input) => ok(await notes.reloadFromDisk(noteIdOf(input))),
    note_set_observation: (input) => ok(notes.setObserve(noteIdOf(input), input['mode'] as 'off' | 'on-demand')),
    note_set_agent_writes: (input) => ok(notes.setAgentWrites(noteIdOf(input), input['mode'] as 'apply' | 'review' | 'none')),
    note_set_format: (input) => ok(notes.setFormat(noteIdOf(input), input['format'] as 'markdown' | 'text')),
    note_dismiss_suggestion: (input) => ok(notes.dismissSuggestion(noteIdOf(input))),
    note_revisions: (input) => ok(notes.revisions(noteIdOf(input))),
    note_revision_text: (input) => ok(notes.revisionText(noteIdOf(input), Number(input['revision']))),
    note_recovery_list: (input) => ok({ copies: notes.recoverable(typeof input['requestId'] === 'string' ? { requestId: input['requestId'] } : {}) }),
    note_restore: (input) => ok(notes.restore(String(input['recoveryId']))),
    note_backlinks: (input) => ok({ notes: notes.backlinks({ kind: input['targetKind'] as 'task', target: String(input['target']) }, ui).map((note) => ({ noteId: note.id, title: note.title })) }),
    note_make_task: async (input) => {
      const noteId = noteIdOf(input);
      const note = notes.get(noteId);
      if (note === undefined) return fail('not_found', `no note ${noteId}`);
      const text = notes.read(noteId, { maxChars: 1_000_000 }, ui).text;
      const lines = text.split('\n');
      const line = lines[Number(input['line']) - 1];
      const title = line === undefined ? undefined : /^\s*[-*+]\s+\[ \]\s+(\S.*)$/.exec(line)?.[1]?.trim();
      if (title === undefined) return fail('invalid_input', 'that line is not an open task item');
      const created = await app('task_create', { title, folderId: tree.get(note.nodeId)?.parentId });
      if (!created.ok) return created;
      lines[Number(input['line']) - 1] = `- [ ] [${title}](agide:task/${(created.value as { id: string }).id})`;
      return ok(await notes.save(noteId, lines.join('\n'), Number(input['expectedRevision'])));
    },

    mount_create: async (input) => {
      const path = await dialogs.desktop.chooseMountPath();
      if (path === undefined) return fail('failed', 'no dialog');
      const parentId = String(input['parentId']);
      const id = randomUUID();
      const title = path.replace(/\/+$/u, '').split('/').at(-1) || 'Mount';
      const made = await inWindow(parentId, title, 'mount', id, (value) => mountIds.push(value), () => mounts.create({ parentId, path }));
      if ('ok' in made) return made;
      const mount = made.value;
      return ok({ ...mount, mountId: mount.id, node: made.node });
    },
    mount_get: (input) => {
      const mount = mounts.get(mountIdOf(input));
      return mount === undefined ? fail('not_found', `no mount ${mountIdOf(input)}`) : ok(mount);
    },
    mount_set_mode: (input) => ok(mounts.setMode(mountIdOf(input), input['mode'] as 'read' | 'read_write')),
    mount_set_agent_access: (input) => ok(mounts.setAgentAccess(mountIdOf(input), input['access'] as 'off' | 'read')),
    mount_set_show_hidden: (input) => ok(mounts.setShowHidden(mountIdOf(input), input['show'] === true)),
    mount_relink: async (input) => {
      const path = await dialogs.desktop.chooseMountPath();
      return path === undefined ? fail('failed', 'no dialog') : ok(await mounts.relink(mountIdOf(input), path));
    },
    mount_reveal: (input) => {
      mounts.reveal(mountIdOf(input), String(input['path']));
      return ok({});
    },
    mount_write_file: async (input) => ok(await mounts.writeFile(mountIdOf(input), String(input['path']), String(input['text']), String(input['expectedSha256']))),
    mount_list_dir: async (input) => ok(await mounts.listDir(mountIdOf(input), typeof input['path'] === 'string' ? input['path'] : '', ui)),
    mount_read: async (input) => ok(await mounts.readFile(mountIdOf(input), typeof input['path'] === 'string' ? input['path'] : '', { ...(typeof input['maxChars'] === 'number' ? { maxChars: input['maxChars'] } : {}) }, ui)),
  };

  const mirror = (command: string, input: In, value: unknown): void => {
    const node = value as TreeNode | { removedIds?: string[] };
    try {
      if (command === 'ui_create_folder') {
        const folder = node as TreeNode;
        treeIds.push(folder.id);
        tree.createFolder({ titleSource: 'user', title: folder.title, parentId: folder.parentId });
      } else if (command === 'ui_rename_node') tree.rename(String(input['nodeId']), String(input['title']), 'user');
      else if (command === 'ui_remove_node') tree.remove(String(input['nodeId']));
    } catch {
      // A node the mirror does not hold (created by the app itself) needs no copy.
    }
  };

  const forwarders: ((event: unknown) => void)[] = [];
  const emit = (event: unknown): void => forwarders.forEach((forward) => forward(event));
  const dirOf = (path: string): string => path.split('/').slice(0, -1).join('/');
  const absolute = (mountId: string, path: string): string => {
    const mount = mounts.get(mountId);
    if (mount === undefined) throw new Error(`no mount ${mountId}`);
    return path === '' ? mount.realPath : `${mount.realPath}/${path}`;
  };
  const stops = [notes.subscribe(emit), mounts.subscribe(emit)];

  return {
    notes,
    mounts,
    fs,
    noteFiles,
    tree,
    settings,
    dialogs,
    home: '/home/ann',
    calls,
    async invoke(command, input) {
      if (!command.startsWith('__')) calls.push({ command, input });
      if (command === '__attach') {
        app = (input as { app: typeof app }).app;
        return ok({});
      }
      if (command === '__mirror') {
        const { name, args, value } = input as { name: string; args: In; value: unknown };
        mirror(name, args, value);
        return ok({});
      }
      const handler = handlers[command];
      if (handler === undefined) return fail('not_built', `the notes backend has no ${command}`);
      try {
        return await handler((input ?? {}) as In);
      } catch (error) {
        return failure(error);
      }
    },
    async editNoteFile(noteId, text) {
      const path = notes.get(noteId)?.file?.path;
      if (path === undefined) throw new Error(`note ${noteId} has no file`);
      noteFiles.external(path, text);
      await notes.checkFile(noteId);
    },
    writeMountFile(mountId, path, text) {
      const target = absolute(mountId, path);
      const existed = fs.exists(target);
      if (existed) fs.write(target, text);
      else fs.file(target, text);
      emit({ type: 'mount.file_changed', mountId, path });
      emit({ type: 'mount.entries_changed', mountId, directories: [dirOf(path)] });
    },
    removeMountPath(mountId, path) {
      fs.remove(absolute(mountId, path));
      emit({ type: 'mount.entries_changed', mountId, directories: [dirOf(path)] });
    },
    announceEntries(mountId, directory) {
      emit({ type: 'mount.entries_changed', mountId, directories: [directory] });
    },
    onEvent(listener) {
      forwarders.push(listener);
    },
    close() {
      for (const stop of stops) stop();
      notes.dispose();
      mounts.dispose();
    },
  };
}

/**
 * Sets the `__agideApi` seam of the page to a wrapper of `window.api`: the `note_*` and `mount_*` commands go to the backend, the
 * folder, rename and removal commands of the window are copied into the mirror tree, and every other command and event passes
 * through. The events of both services reach the window's subscribers.
 */
export async function attachNotesBackend(page: Page, backend: NotesBackend): Promise<void> {
  const id = randomBytes(4).toString('hex');
  await page.exposeFunction(`__agideNotes${id}`, (command: string, input: unknown) => backend.invoke(command, input));
  await page.evaluate((suffix: string) => {
    const scope = globalThis as unknown as Record<string, any>;
    const original = scope['api'];
    const listeners = new Set<(event: unknown) => void>();
    const toBackend = (command: string, input?: unknown): Promise<unknown> => scope[`__agideNotes${suffix}`](command, input);
    scope['__agideApi'] = {
      invoke: async (command: string, input?: unknown) => {
        if (command.startsWith('note_') || command.startsWith('mount_')) return toBackend(command, input);
        const result = await original.invoke(command, input);
        if (result.ok && (command === 'ui_create_folder' || command === 'ui_rename_node' || command === 'ui_remove_node')) void toBackend('__mirror', { name: command, args: input, value: result.value }); // not awaited: the tree pane starts renaming a new node when the answer arrives, before the next event
        return result;
      },
      listCommands: () => original.listCommands(),
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        const off = original.subscribe(listener);
        return () => {
          listeners.delete(listener);
          off();
        };
      },
    };
    scope['__agideEmit'] = (event: unknown) => listeners.forEach((listener) => listener(event));
    scope[`__agideAppCall${suffix}`] = (command: string, input: unknown) => original.invoke(command, input);
  }, id);
  const callApp = (command: string, input: unknown): Promise<CommandResult> => page.evaluate(([name, args, suffix]) => (globalThis as unknown as Record<string, (c: string, i: unknown) => Promise<CommandResult>>)[`__agideAppCall${suffix as string}`]!(name as string, args), [command, input, id] as const);
  await backend.invoke('__attach', { app: callApp });
  const forward = (event: unknown): void => void page.evaluate((value) => (globalThis as unknown as { __agideEmit(event: unknown): void }).__agideEmit(value), event).catch(() => undefined);
  backend.onEvent(forward);
}
