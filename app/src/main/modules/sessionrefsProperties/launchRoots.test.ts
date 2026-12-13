import { expect, it } from 'vitest';
import { projectFolderOf } from '../../../core/session/projectFolder';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { check, key, line, moduleRig, property, random, scratch, user } from './support';

property('allows only the configuration root to be a linked reference directory', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  for await (const seed of seeds) {
    const part = random(seed)(3);
    const dir = join(root, 'case' + seed);
    const config = join(dir, 'config');
    const parts = [config, join(config, 'projects'), join(config, 'projects', projectFolderOf(root))];
    const moved = join(dir, 'target');
    mkdirSync(parts[2]!, { recursive: true });
    renameSync(parts[part]!, moved);
    symlinkSync(moved, parts[part]!);
    rig.profile.store.updateSettings(rig.profile.id, { claudeConfig: { mode: 'directory', path: config } });
    const sessions = new FakeSessionService();
    const id = 'one';
    const file = join(parts[2]!, id + '.jsonl');
    const handle = rig.start(sessions);
    try {
      await sessions.create({ id, cwd: root, folderId: 'work' });
      writeFileSync(file, line(user(key(1))));
      handle.tick();
      await handle.service.idle();
      check('only the configured root can be linked', seed, handle.service.store.find({ ref: key(1) }),
        part === 0 ? [id] : [], () => 'linked component ' + part);
    } finally { await sessions.close(id); await handle.dispose(); }
  }
});

it('retains the real parent of a configuration directory created after launch', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const alias = join(root, 'linked-parent');
  const actual = join(root, 'parent');
  mkdirSync(actual);
  symlinkSync(actual, alias);
  rig.profile.store.updateSettings(rig.profile.id, { claudeConfig: { mode: 'directory', path: join(alias, 'config') } });
  const sessions = new FakeSessionService();
  const handle = rig.start(sessions);
  const id = 'one';
  try {
    await sessions.create({ id, cwd: root, folderId: 'work' });
    const project = join(actual, 'config', 'projects', projectFolderOf(root));
    mkdirSync(project, { recursive: true });
    const file = join(project, id + '.jsonl');
    writeFileSync(file, line(user(key(1))));
    handle.tick();
    await handle.service.idle();
    expect(handle.service.store.offsetOf(id)?.path).toBe(file);
  } finally { await sessions.close(id); await handle.dispose(); }
});
