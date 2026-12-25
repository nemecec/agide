import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { MemoryClaudeFs, nodeClaudeFs } from '../../claudefs';
import { IMPORT_RESULTS } from '../schemas';
import { createSourceHandlers } from './index';

it.each(['node', 'memory'])('discovers and scans a picked place using the %s filesystem', async implementation => {
  const memory = new MemoryClaudeFs();
  const disk = implementation === 'node';
  const base = disk ? realpathSync(mkdtempSync(join(tmpdir(), 'import-sources-'))) : '/fixture';
  if (disk) onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const fs = disk ? nodeClaudeFs : memory;
  const link = disk ? symlinkSync : memory.symlink.bind(memory);
  const home = join(base, 'home');
  const importsDir = join(base, 'imports');
  const parent = join(base, 'picked');
  const project = join(parent, 'source/projects/p');
  const id = randomUUID();
  fs.ensureDir(project);
  fs.ensureDir(home);
  fs.writeNew(join(project, id + '.jsonl'), Buffer.from(JSON.stringify({ type: 'user', cwd: base, message: { content: 'fixture' } })), 0o600);
  link(join(project, id + '.jsonl'), join(project, randomUUID() + '.jsonl'));
  const commands = () => createSourceHandlers({ fs, importsDir, home, profileFolders: () => [], chooseDirectory: async () => parent,
    profileId: 'own', ownFolder: () => undefined,
    importedIds: () => new Map(), sessionMembership: () => () => false, target: () => ({ loginEmail: undefined, refusesDirectory: () => undefined }) });
  const first = commands();
  const ctx = { caller: { kind: 'ui' } } as const;
  const added = await first.import_place_add({}, ctx);
  expect(added).toMatchObject({ place: { path: parent, kind: 'parent' } });
  first.dispose();
  const h = commands();
  const { sources } = IMPORT_RESULTS.import_sources.parse(await h.import_sources({}, ctx));
  expect(sources.map(s => s.sessionCount)).toEqual([1]);
  const { items } = IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ sourceIds: sources.map(s => s.sourceId), hideImported: true, hideArchived: true }, ctx));
  expect(items).toMatchObject([{ sessionId: id, title: 'fixture', cwd: base, cwdExists: true }]);
  expect(fs.lstatFull(join(importsDir, 'places.json'))!.mode & 0o777).toBe(0o600);
  h.dispose();
});
