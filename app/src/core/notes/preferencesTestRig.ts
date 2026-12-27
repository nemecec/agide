import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import { SqliteAccessBroker } from '../access/SqliteAccessBroker';
import { registerAccessCommands } from '../access/accessCommands';
import { createAccessHandlers } from '../access/createAccessHandlers';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller } from '../commands/types';
import { folderOf } from '../commands/presentCaller';
import { AssistantRegistry } from '../assistant/registry';
import { AssistantPreferencesRows, SqliteAuditStore } from '../assistant/auditStore';
import { TrustedPreferences, PREFERENCES_STARTER } from '../assistant/preferences';
import { createPreferencesNotePolicy } from '../assistant/preferencesPolicy';
import { assistantCalls } from '../assistant/commands';
import { InMemoryNoteService } from './InMemoryNoteService';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { extractMdastFacts } from './mdastFacts';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import { registerNoteAccess } from './noteAccess';
import { registerNoteCommands } from './commands';
import { createNoteHandlers } from './createNoteHandlers';
import type { NoteEvent } from './types';

export function preferencesRig(sqlite = false, sqliteBroker = false, installPolicy = true) {
  const directory = mkdtempSync(join(tmpdir(), 'preferences-contract-'));
  const db = openStore(join(directory, 'profile.db'));
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const registry = new AssistantRegistry({ db, tree });
  const folder = tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  const sealed = tree.seal(folder.id, 'assistant');
  registry.begin('current', folder.id);
  const leaf = sealed.createLeaf({ parentId: folder.id, title: 'Assistant', titleSource: 'app', surfaceType: 'claude-session', surfaceId: 'current' });
  registry.setLeaf('current', leaf.id);
  const live = new Set(['current']);
  const files = new InMemoryNoteFiles();
  const notes = sqlite ? new SqliteNoteService({ db, tree, files, extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS }) : new InMemoryNoteService({ tree, files, settings: () => DEFAULT_NOTES_SETTINGS });
  const note = notes.create({ folderId: folder.id, title: 'Preferences', titleSource: 'app', body: PREFERENCES_STARTER }, { kind: 'ui' }, sealed);
  notes.setAgentWrites(note.id, 'review');
  notes.setObserve(note.id, 'off');
  const rows = new AssistantPreferencesRows(db);
  const moved = vi.fn();
  const preferences = new TrustedPreferences({ rows, notes, moved, now: () => new Date() });
  preferences.begin(note.id);
  let recorded: string | undefined = note.id;
  const policy = createPreferencesNotePolicy({ registry, tree, notes, rows, preferencesNoteId: () => recorded, isLive: id => live.has(id) && folderOf(tree, id) === registry.folderId });
  const disposePolicy = installPolicy ? notes.setPreferencesPolicy(policy) : () => undefined;
  const events: NoteEvent[] = [];
  notes.subscribe(event => { events.push(event); if (event.type === 'note.changed' && event.noteId === recorded) preferences.followSave(event.noteId, event); });
  const settings = { waitSeconds: 0, requestHours: 24 };
  const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
  const options = { db, inbox, delivery, settings: () => settings, sessionTitle: () => 'Assistant', isLive: (id: string) => live.has(id), folderOf: (id: string) => folderOf(tree, id), inScope: (target: { nodeId: string }, id: string) => tree.isWithin(target.nodeId, id) };
  const broker = sqliteBroker ? new SqliteAccessBroker(options) : new InMemoryAccessBroker(options);
  const access = registerNoteAccess({ broker, tree, inbox, notes, log: () => undefined });
  const commands = new CommandRegistry();
  const audit = new SqliteAuditStore(db);
  commands.setAssistantCalls(assistantCalls({ registry, tree, audit, log: () => undefined }));
  registerNoteCommands(commands, createNoteHandlers({ notes, tree, inbox, commands, broker, access, log: () => undefined, notesDir: directory, dialogs: () => ({ chooseSavePath: async () => undefined, chooseOpenFile: async () => undefined, revealInFinder: () => undefined }) }));
  registerAccessCommands(commands, createAccessHandlers({ broker, settings: () => settings }));
  const caller = { kind: 'mcp', sessionId: 'current', folderId: folder.id, toolSet: 'assistant' } as const;
  const agent = { kind: 'agent', sessionId: caller.sessionId, folderId: folder.id } as const;
  const call = (id: string, input: unknown, from: Caller = { kind: 'ui' }) => commands.invoke(id, input, from);
  const value = async <T>(id: string, input: unknown, from?: Caller): Promise<T> => {
    const result = await call(id, input, from);
    if (!result.ok) throw new Error(result.error.message);
    return result.value as T;
  };
  return { settings, directory, db, tree, inbox, registry, folder, sealed, leaf, live, notes, files, note, rows, preferences, policy, disposePolicy, events, moved, broker, access, commands, audit, caller, agent, call, value,
    record(id: string | undefined) { recorded = id; },
    text() { return notes.read(note.id, { maxChars: 1_000_000 }, { kind: 'ui' }).text; },
    close() { access.dispose(); broker.dispose(); notes.dispose(); inbox.dispose(); db.close(); rmSync(directory, { recursive: true }); },
  };
}
