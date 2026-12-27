// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { JanitorSection } from './JanitorSection';
let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(value => value.textContent === text)!;
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
const empty = {
  matches: [],
  kept: []
};
async function mount(extra: Record<string, unknown> = {}) {
  const fake = installFakeApi({
    janitor_rules: {
      rules: [],
      kept: []
    },
    ui_list_tree: {
      nodes: [{
        id: 'folder',
        kind: 'folder',
        title: 'Folder', parentId: null
      }]
    },
    janitor_preview: empty,
    ...extra
  });
  rendered = await render(createElement(JanitorSection));
  return fake;
}
it('requires a current preview before saving, including after each edit and obsolete answers', async () => {
  const fake = await mount();
  expect(button('Save').disabled, 'no initial preview').toBe(true);
  for (const [label, value] of [['After days', '8'], ['Folder', 'folder'], ['What', 'finished-task']]) {
    await click(button('Show matches'));
    expect(button('Save').disabled, 'current preview enables save').toBe(false);
    await setValue(field(label!), value!);
    expect(button('Save').disabled, `${label} edit invalidates preview`).toBe(true);
  }
  let finish!: (value: unknown) => void;
  fake.respond('janitor_preview', () => new Promise(resolve => {
    finish = resolve;
  }));
  await click(button('Show matches'));
  await setValue(field('After days'), '9');
  await act(async () => finish(empty));
  expect(button('Save').disabled, 'obsolete preview cannot enable save').toBe(true);
  fake.respond('janitor_preview', empty);
  await click(button('Show matches'));
  expect(button('Save').disabled, 'preview of present values enables save').toBe(false);
  await click(button('Save'));
  expect(fake.invoke, 'saves current scope').toHaveBeenCalledWith('janitor_rule_define', {
    subject: 'finished-task',
    folderId: 'folder',
    afterDays: 9, approval: 'ask'
  });
  expect(button('Save').disabled, 'successful save clears preview').toBe(true);
});
it('shows matches and kept reasons with plain titles, and command refusals', async () => {
  await mount({
    ui_list_tree: {
      nodes: [{
        id: 'n',
        kind: 'folder',
        title: 'Name\u202e'
      }]
    },
    janitor_preview: {
      matches: [{
        nodeId: 'n'
      }],
      kept: [{
        nodeId: 'missing',
        check: 'content'
      }]
    },
    janitor_rule_define: {
      ok: false,
      error: {
        code: 'failed',
        message: 'A rule cannot be saved.'
      }
    }
  });
  await click(button('Show matches'));
  expect(document.querySelector('[data-testid="janitor-preview"]')?.textContent, 'plain title').toContain('Name\\u{202E}');
  expect(document.querySelector('[data-testid="janitor-preview"]')?.textContent, 'kept reason').toContain('card cannot name every node');
  await click(button('Save'));
  expect(document.querySelector('[role="alert"]')?.textContent, 'command refusal').toBe('A rule cannot be saved.');
});
it('edits, toggles, deletes, sweeps and unkeeps through UI commands', async () => {
  const fake = await mount({
    janitor_rules: {
      rules: [{
        id: 'r',
        subject: 'ended-session',
        folderId: null,
        afterDays: 7,
        enabled: true
      }],
      kept: ['folder']
    },
    janitor_sweep: {
      proposalIds: ['p']
    }
  });
  await click(button('Edit'));
  expect(field('What').disabled, 'update keeps subject').toBe(true);
  await setValue(field('After days'), '10');
  await click(button('Show matches'));
  await click(button('Save'));
  expect(fake.invoke, 'updates rule').toHaveBeenCalledWith('janitor_rule_update', {
    ruleId: 'r',
    folderId: null,
    afterDays: 10, approval: 'ask'
  });
  await click(document.querySelector('[role="switch"]')!);
  expect(fake.invoke, 'toggle').toHaveBeenCalledWith('janitor_rule_set_enabled', {
    ruleId: 'r',
    enabled: false
  });
  await click(button('Delete'));
  expect(fake.invoke, 'delete').toHaveBeenCalledWith('janitor_rule_delete', {
    ruleId: 'r'
  });
  await click(button('Take off the list'));
  expect(fake.invoke, 'unkeep').toHaveBeenCalledWith('janitor_unkeep', {
    nodeIds: ['folder']
  });
  await click(button('Look now'));
  expect(document.querySelector('[role="status"]')?.textContent, 'sweep count').toBe('The check finished. Cleanup results and requests are in the inbox.');
  fake.respond('janitor_sweep', {
    proposalIds: []
  });
  await click(button('Look now'));
  expect(document.querySelector('[role="status"]')?.textContent, 'empty sweep').toBe('The check finished. Cleanup results and requests are in the inbox.');
});
it('reloads for rule and cleanup events and removes subscriptions', async () => {
  const fake = await mount();
  for (const kind of ['rule', 'cleanup'] as const) {
    const before = fake.invoke.mock.calls.filter(call => call[0] === 'janitor_rules').length;
    await act(async () => fake.emit({
      type: 'proposal.changed',
      kind,
      proposalId: 'p',
      origin: 'janitor',
      state: 'performed'
    }));
    expect(fake.invoke.mock.calls.filter(call => call[0] === 'janitor_rules').length, `${kind} refresh`).toBe(before + 1);
  }
  await rendered!.unmount();
  rendered = undefined;
  expect(fake.subscriberCount(), 'subscriptions released').toBe(0);
});
it('refuses days outside the bounds', async () => {
  await mount();
  for (const days of ['0', '366', '1.5']) {
    await setValue(field('After days'), days);
    expect(button('Show matches').disabled, 'invalid days block preview').toBe(true);
    expect(button('Save').disabled, 'invalid days block save').toBe(true);
  }
});
it('refreshes match and Keep titles after tree events', async () => {
  const fake = await mount({
    janitor_rules: {
      rules: [],
      kept: ['folder']
    },
    janitor_preview: {
      matches: [{
        nodeId: 'folder'
      }],
      kept: []
    }
  });
  const node = {
    id: 'folder',
    kind: 'folder' as const,
    title: 'Renamed',
    titleSource: 'user' as const,
    parentId: null,
    order: 0,
    createdAt: '',
    updatedAt: ''
  };
  fake.respond('ui_list_tree', {
    nodes: [node]
  });
  await act(async () => fake.emit({
    type: 'tree.node_renamed',
    node,
    previousTitle: 'Folder'
  }));
  await click(button('Show matches'));
  expect(document.querySelector('[data-testid="janitor-preview"]')?.textContent, 'preview uses renamed title').toContain('Renamed');
  expect(button('Take off the list').parentElement?.textContent, 'Keep uses renamed title').toContain('Renamed');
});

it('describes working-folder check failures in the preview', async () => {
  await mount({ janitor_preview: { matches: [], kept: [{ nodeId: 'folder', check: 'clean' }] } });
  await click(button('Show matches'));
  expect(document.querySelector('[data-testid="janitor-preview"]')?.textContent, 'preview does not infer a cause for a failed check').toContain('Kept: its working folder could not pass the cleanup checks');
});
it('requires preview for explicit mode, resets scope edits and can revoke without preview', async () => {
 const fake = await mount();
 expect(field('Approval').value, 'new rules ask').toBe('ask');
 await click(button('Show matches')); await setValue(field('Approval'), 'always');
 expect(button('Save').disabled, 'mode change invalidates preview').toBe(true);
 await click(button('Show matches'));
 expect(fake.invoke, 'preview omits mode').toHaveBeenCalledWith('janitor_preview', { subject: 'ended-session', folderId: null, afterDays: 7 });
 await setValue(field('After days'), '8'); await setValue(field('After days'), '7');
 expect(field('Approval').value, 'scope change and revert stays ask').toBe('ask');
 await setValue(field('Approval'), 'always'); await click(button('Show matches')); await click(button('Save'));
 expect(fake.invoke, 'deliberate save includes authority').toHaveBeenCalledWith('janitor_rule_define', { subject: 'ended-session', folderId: null, afterDays: 7, approval: 'always' });
});
it('Ask each time revokes a stored automatic rule without a preview', async () => {
 const fake = await mount({ janitor_rules: { rules: [{ id: 'r', subject: 'ended-session', folderId: null, afterDays: 7, approval: 'always', enabled: true, createdBy: 'user', createdAt: '2026-01-01', rank: 0 }], kept: [] } });
 await click(button('Ask each time'));
 expect(fake.invoke, 'one-click downgrade').toHaveBeenCalledWith('janitor_rule_update', { ruleId: 'r', approval: 'ask' });
 expect(fake.invoke, 'revocation needs no preview').not.toHaveBeenCalledWith('janitor_preview', expect.anything());
});
