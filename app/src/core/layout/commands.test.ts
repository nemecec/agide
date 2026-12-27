import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIRST_PARTY_MANIFEST, InMemoryBlockRegistry, PRESETS } from '../blocks/index';
import { CommandRegistry } from '../commands/CommandRegistry';
import { ContextStore } from '../context/index';
import type { TreeService } from '../tree/types';
import { registerLayoutCommands } from './commands';
import { InMemoryLayoutHistory } from './LayoutHistory';
import { LayoutFiles } from './LayoutFiles';
import { LayoutManager } from './LayoutManager';
import { removeTrees } from '../fixtures/tempTrees';

describe('layout_apply', () => {
  let dir: string;
  let manager: LayoutManager;
  let commands: CommandRegistry;
  let onApplied: () => void;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agide-layout-commands-'));
    const blocks = new InMemoryBlockRegistry();
    blocks.register(FIRST_PARTY_MANIFEST, 'first-party');
    onApplied = () => undefined;
    manager = new LayoutManager({
      files: new LayoutFiles(join(dir, 'layouts'), join(dir, 'window.json')),
      presets: PRESETS,
      registry: blocks,
      history: new InMemoryLayoutHistory(),
      emit: (event) => {
        if (event.type === 'layout.applied') onApplied();
      },
    });
    manager.start();
    commands = new CommandRegistry();
    registerLayoutCommands(commands, {
      manager,
      blocks,
      context: new ContextStore(() => undefined),
      tree: {} as TreeService,
      capture: () => Promise.reject(new Error('no window in this test')),
    });
  });
  afterEach(() => {
    try {
      manager.stop();
    } finally {
      removeTrees(dir);
    }
  });

  it('bounds patch operations before applying a layout', async () => {
    const operation = { op: 'replace', path: '/title', value: 'Bounded' };
    const before = manager.get();
    const refused = await commands.invoke('layout_apply', { expectedRevision: 1, patch: Array(201).fill(operation) }, { kind: 'ui' });
    expect(refused, 'oversized patches have an actionable refusal').toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining('200') } });
    expect(manager.get(), 'refusal leaves the layout unchanged').toEqual(before);
    expect(await commands.invoke('layout_apply', { expectedRevision: 1, patch: Array(200).fill(operation) }, { kind: 'ui' }), 'the boundary is accepted').toMatchObject({ ok: true, value: { changed: true } });
  });

  it('replies before it answers the read of the layout that its event makes the window send', async () => {
    const order: string[] = [];
    let read: Promise<unknown> = Promise.resolve();
    // The window reads the layout again when the event reaches it, as a new message: main takes the read up in a later task.
    onApplied = () => {
      read = new Promise((resolve) => setImmediate(resolve)).then(() => commands.invoke('layout_get', {}, { kind: 'ui' })).then(() => order.push('read'));
    };
    const reply = commands.invoke('layout_apply', { expectedRevision: 1, patch: [{ op: 'replace', path: '/title', value: 'Mine' }] }, { kind: 'ui' }).then((result) => {
      order.push('reply');
      return result;
    });
    expect(await reply, 'the change is applied').toMatchObject({ ok: true, value: { revision: 2 } });
    await read;
    expect(order, 'the reply of the change comes before the answer to the read that its event starts, so the dock knows the revision as its own').toEqual(['reply', 'read']);
  });
});
