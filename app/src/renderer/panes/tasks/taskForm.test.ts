import { describe, expect, it } from 'vitest';
import type { Task } from '../../../core/inbox/types';
import { blankTaskForm, checkTaskForm, createInput, formFromTask, patchInput } from './taskForm';

const task: Task = {
  id: 't1',
  folderId: 'f1',
  title: 'Write the record',
  notes: 'Two pages',
  state: 'open',
  owner: { kind: 'user' },
  externalUrl: 'https://example.test/issue/1',
  dueAt: '2026-11-18T07:00:30.000Z',
  position: 0,
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
};
const zone = 'Europe/Tallinn';

describe('formFromTask', () => {
  it('shows the due time to the minute in the zone and empty fields for a bare task', () => {
    expect(formFromTask(task, zone), 'form of a full task').toEqual({ title: 'Write the record', notes: 'Two pages', due: '2026-11-18T09:00', externalUrl: 'https://example.test/issue/1', state: 'open' });
    const { notes: _notes, dueAt: _dueAt, externalUrl: _externalUrl, ...bare } = task;
    expect(formFromTask(bare, zone), 'form of a bare task').toMatchObject({ notes: '', due: '', externalUrl: '' });
  });
});

describe('checkTaskForm', () => {
  const check = (patch: Partial<typeof blankTaskForm>) => checkTaskForm({ ...blankTaskForm, title: 'T', ...patch }, zone);

  it('accepts a title alone and a title with a due time and a web address', () => {
    expect(check({}).ok, 'title only').toBe(true);
    expect(check({ due: '2026-11-18T09:00', externalUrl: 'https://example.test/a' }).ok, 'all fields').toBe(true);
  });

  it('names the field that is wrong', () => {
    expect(check({ title: '   ' }), 'empty title').toMatchObject({ ok: false, field: 'title' });
    expect(check({ title: 'x'.repeat(201) }), 'long title').toMatchObject({ ok: false, field: 'title' });
    expect(check({ due: '2026-02-31T09:00' }), 'impossible date').toMatchObject({ ok: false, field: 'due' });
    expect(check({ externalUrl: 'javascript:alert(1)' }), 'script address').toMatchObject({ ok: false, field: 'url' });
    expect(check({ externalUrl: 'not a url' }), 'text').toMatchObject({ ok: false, field: 'url' });
  });
});

describe('createInput', () => {
  it('sends the title and the folder, and only the optional fields that have text', () => {
    expect(createInput({ ...blankTaskForm, title: ' Plan ' }, 'f1', zone), 'title only').toEqual({ title: 'Plan', folderId: 'f1' });
    expect(createInput({ ...blankTaskForm, title: 'Plan', notes: 'n', externalUrl: ' https://example.test/a ', due: '2026-11-18T09:00' }, null, zone), 'every field').toEqual({
      title: 'Plan',
      folderId: null,
      notes: 'n',
      externalUrl: 'https://example.test/a',
      dueAt: '2026-11-18T07:00:00.000Z',
    });
  });
});

describe('patchInput', () => {
  it('sends nothing but the id when the form is unchanged, so a due time with seconds keeps its reminder', () => {
    expect(patchInput(task, formFromTask(task, zone), zone), 'unchanged form').toEqual({ taskId: 't1' });
  });

  it('sends the changed fields and null for a cleared one', () => {
    const form = { ...formFromTask(task, zone), title: 'Write it', notes: '  ', due: '', externalUrl: '', state: 'done' as const };
    expect(patchInput(task, form, zone), 'every field changed').toEqual({ taskId: 't1', title: 'Write it', notes: null, expectedNotes: 'Two pages', dueAt: null, externalUrl: null, state: 'done' });
  });

  it('converts a new due time to an instant', () => {
    expect(patchInput(task, { ...formFromTask(task, zone), due: '2026-11-19T10:30' }, zone), 'new due time').toEqual({ taskId: 't1', dueAt: '2026-11-19T08:30:00.000Z' });
  });
});
