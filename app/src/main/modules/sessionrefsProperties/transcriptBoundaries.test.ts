import { projectFolderOf } from '../../../core/session/projectFolder';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { LINE_CAP, MemorySessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { AGENT_TEXT_PREFIX } from '../../../core/session/agentText';
import { MESSAGE_LINES } from '../../../core/coord/types';
import { readAppendedFrom } from '../../../core/usage/readAppended';
import { check, key, line, moduleRig, property, random, scratch, user } from './support';

property('preserves prompt classification across BOM, line cap, split polls, and non-user records', async (seeds, signal) => {
  const file = join(scratch(), 'task.jsonl');
  for await (const seed of seeds) {
    const rand = random(seed);
    const bom = rand(2) ? '\uFEFF' : '';
    const delta = [-1, 0, 1, 7, 128][rand(5)]!;
    const variant = rand(7);
    const prefix = ['Composed task', 'Assistant text', 'A meta message', 'Result text', AGENT_TEXT_PREFIX + 'typed', MESSAGE_LINES.noticeLine, 'Image caption'][variant]!;
    const make = (padding: string) => {
      switch (variant) {
        case 1:
          return {
            type: 'assistant',
            message: { content: prefix },
            data: padding
          };
        case 2:
          return {
            message: { content: prefix },
            data: padding,
            isMeta: true,
            type: 'user'
          };
        case 3:
          return user([{ type: 'tool_result', content: padding }, { type: 'text', text: prefix }]);
        case 6:
          return user([{
            type: 'image',
            source: { type: 'base64', data: padding }
          }, { text: prefix, type: 'text' }]);
        default:
          return {
            type: 'user',
            message: { content: prefix },
            attachment: padding
          };
      }
    };
    const size = LINE_CAP + delta;
    const record = bom + JSON.stringify(make('a'.repeat(size - Buffer.byteLength(JSON.stringify(make(''))))));
    const store = new MemorySessionRefsStore();
    const scan = () => scanTranscriptForRefs({ sessionId: 'one', path: file, store, signal, taskStart: true });
    const first = Math.min(Buffer.byteLength(record), LINE_CAP + [0, 1, 4, 50][rand(4)]!);
    const bytes = Buffer.from(record);
    writeFileSync(file, bytes.subarray(0, first));
    await scan();
    check('partial line stays uncommitted', seed, store.offsetOf('one')?.offset, 0, () => String(first));
    appendFileSync(file, Buffer.concat([bytes.subarray(first), Buffer.from('\n' + line(user('Review sample/repo#1')))]));
    await scan();
    const rows = store.labelsOf('one').map(r => [r.relation, r.inUserMessage]);
    check('next review classification', seed, rows, variant === 0 || variant === 6 ? [['mentioned', true], ['review', false]] : [['mentioned', false]], () => JSON.stringify({ variant, first, bom: !!bom, size }));
  }
});

it('a long prompt that contains quoted Windows paths counts as the first task prompt', async () => {
  const file = join(scratch(), 'task.jsonl');
  const unit = 'C:\\work\\src\\';
  const base = 'Files in ' + unit.repeat(100);
  const review = line(user('Review sample/repo#7'));
  const scan = async (padding: number, size: number) => {
    const store = new MemorySessionRefsStore();
    const text = ' '.repeat(padding) + base;
    writeFileSync(file, line({
      type: 'user',
      message: { content: text },
      attachment: 'a'.repeat(size)
    }) + review);
    await scanTranscriptForRefs({ sessionId: 'one', path: file, store, taskStart: true });
    return store.labelsOf('one').map(r => [r.relation, r.inUserMessage]);
  };
  for (let n = 0; n < 16; n++) {
    const expected = await scan(n, 0);
    const got = await scan(n, LINE_CAP);
    expect(got).toEqual(expected);
  }
});

property('refuses linked descendants inserted before polling or between slices', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  const file = rig.file('one');
  for await (const seed of seeds) {
    const rand = random(seed);
    const directory = rand(2) ? dirname(file) : dirname(dirname(file));
    const betweenSlices = !!rand(2);
    const moved = directory + '-away';
    const sessions = new FakeSessionService();
    const h = rig.start(sessions);
    let linked = false;
    const swap = () => {
      renameSync(directory, moved);
      symlinkSync(moved, directory);
      linked = true;
    };
    try {
      await sessions.create({ id: 'one', cwd: root, folderId: 'work' });
      writeFileSync(file, line(user(key(1))));
      h.tick();
      await h.service.idle();
      if (betweenSlices) {
        appendFileSync(file, ' '.repeat(LINE_CAP - 1) + '\n' + line(user(key(2))));
        const result = await scanTranscriptForRefs({
          sessionId: 'one',
          path: file,
          anchor: root,
          store: h.service.store,
          signal,
          yield: async () => {
            if (!linked) swap();
          }
        });
        check('next slice refused', seed, result.status, 'linked', () => directory);
      } else {
        appendFileSync(file, line(user(key(2))));
        swap();
        h.tick();
        await h.service.idle();
      }
      check('no label through a linked component', seed, h.service.store.find({ ref: key(2) }), [], () => directory);
      unlinkSync(directory);
      renameSync(moved, directory);
      linked = false;
      h.tick();
      await h.service.idle();
      check('resumes when the directory is restored', seed, h.service.store.find({ ref: key(2) }), ['one'], () => directory);
    } finally {
      if (linked) {
        unlinkSync(directory);
        renameSync(moved, directory);
      }
      await sessions.close('one');
      await h.dispose();
    }
  }
});

it('canonicalizes configuration spellings at launch and keeps the selected target when an alias changes', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const actual = join(root, 'actual');
  const alias = join(root, 'alias');
  const other = join(root, 'other');
  const suffix = join('projects', projectFolderOf(root), 'one.jsonl');
  for (const [dir, n] of [[actual, 1], [other, 99]] as const) {
    mkdirSync(dirname(join(dir, suffix)), { recursive: true });
    writeFileSync(join(dir, suffix), line(user(key(n))));
  }
  mkdirSync(join(actual, 'unused'));
  symlinkSync(actual, alias);
  for (const config of [actual + '/', actual + '/.', actual + '/unused/..', alias]) {
    const sessions = new FakeSessionService();
    rig.profile.store.updateSettings(rig.profile.id, {
      claudeConfig: { mode: 'directory', path: config }
    });
    const h = rig.start(sessions);
    try {
      await sessions.create({ id: 'one', folderId: 'work', cwd: root });
      if (config === alias) {
        unlinkSync(alias);
        symlinkSync(other, alias);
      }
      h.tick();
      await h.service.idle();
      expect(h.service.store.offsetOf('one')?.path).toBe(join(actual, suffix));
      expect(h.service.store.labelsOf('one').map(r => r.refKey)).toEqual([key(1)]);
    } finally {
      await sessions.close('one');
      await h.dispose();
    }
  }
  const file = join(actual, suffix);
  expect(readAppendedFrom(file, 0, 64, actual + '/').status).toBe('ok');
  expect(readAppendedFrom(file, 0, 64, actual + '/.').status).toBe('unreadable');
  expect(readAppendedFrom(file, 0, 64, actual + '/unused/..').status).toBe('unreadable');
});
