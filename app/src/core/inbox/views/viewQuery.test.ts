import { describe, expect, it } from 'vitest';
import { BUILTIN_VIEWS, type InboxView } from '../viewTypes';
import { viewFolder, viewQuery } from './viewQuery';

const stored = (extra: Partial<InboxView> = {}): InboxView => ({ id: 'v', name: 'V', folderId: null, filter: {}, sort: 'time', position: 5, builtin: false, ...extra });
const builtin = (id: string): InboxView => BUILTIN_VIEWS.find((view) => view.id === id) as InboxView;

describe('viewFolder', () => {
  it('lets a built-in view follow the pane folder and a saved view keep its own', () => {
    expect(viewFolder(builtin('all'), 'pane'), 'built-in view in a scoped pane').toBe('pane');
    expect(viewFolder(builtin('all'), undefined), 'built-in view in an unscoped pane').toBeUndefined();
    expect(viewFolder(stored({ folderId: 'own' }), 'pane'), 'a saved view ignores the pane folder').toBe('own');
    expect(viewFolder(stored(), 'pane'), 'a saved view without a folder reads everything').toBeUndefined();
  });
});

describe('viewQuery', () => {
  it('turns the filter of the built-in views into the fields of inbox_list', () => {
    expect(viewQuery(builtin('all'), undefined), 'All').toEqual({ states: ['new', 'seen', 'snoozed'] });
    expect(viewQuery(builtin('needs-me'), 'f1'), 'Needs me in a folder').toEqual({ folderId: 'f1', kinds: ['input', 'approval', 'review'], states: ['new', 'seen'] });
    expect(viewQuery(builtin('done'), undefined), 'Done').toEqual({ states: ['done'] });
  });

  it('passes every filter field of a saved view and trims the text', () => {
    const view = stored({ folderId: 'own', filter: { kinds: ['failure'], states: ['new'], minUrgency: 'high', sources: ['hook'], text: '  boom ' } });
    expect(viewQuery(view, 'pane'), 'all fields').toEqual({ folderId: 'own', kinds: ['failure'], states: ['new'], minUrgency: 'high', sources: ['hook'], text: 'boom' });
  });

  it('leaves out a text that is blank and a list that is not set', () => {
    expect(viewQuery(stored({ filter: { text: '   ' } }), undefined), 'blank text').toEqual({});
  });
});
