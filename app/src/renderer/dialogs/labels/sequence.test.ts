// @vitest-environment jsdom
import type { Label } from '../../../core/import/types';
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { randomFor, seedChunks } from '../../testing/sessionLabelSeeds';
import { DialogHost } from '../DialogHost';
import { closeDialog, openDialog } from '../dialogStore';

afterEach(() => vi.useRealTimers());
for (const seeds of seedChunks(3)) it('dialog actions D1–D3, seeds ' + seeds[0] + '–' + seeds.at(-1), async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  for (const seed of seeds) {
    const pick = randomFor(seed);
    const pending: { finish: () => void; write: boolean; version: number; labels: Label[] }[] = [];
    let version = 0, newestRead = 0, revision = 0;
    let expected: Label[] = [];
    const command = (write: boolean) => () => new Promise(resolve => {
      version++;
      if (!write) newestRead = version;
      const count = seed === 1 && version === 1 ? 400 : 3 + pick(3);
      const labels = Array.from({ length: count }, (_, i): Label => ({
        refKind: i % 3 === 0 ? 'jira' : 'pr',
        refKey: (i % 3 === 0 ? 'DEMO-' : 'sample/repo#') + (version * 1000 + i),
        relation: (['mentioned', 'review', 'created'] as const)[i % 3]!,
        addedBy: (['scan', 'agent', 'user'] as const)[i % 3]!,
        firstSeenAt: '2026-01-01', suppressed: false, inUserMessage: false,
      }));
      pending.push({ write, version, labels, finish: () => resolve({ labels }) });
    });
    const fake = installFakeApi({ session_labels_get: command(false), session_label_set: command(true), session_label_remove: command(true),
      browser_views_suspend: { stills: [] }, browser_views_resume: {} });
    const view = await render(createElement(DialogHost));
    try {
      await act(async () => openDialog({ kind: 'session-labels', title: 'Sample', sessionId: 's' }));
      const box = document.querySelector<HTMLInputElement>('[role=dialog] input')!;
      const actions = ['reply', 'add', 'event', 'tick', 'remove'];
      for (const action of ['reply', 'add', 'event', 'tick', 'reply', 'tick', ...Array.from({ length: 18 }, () => actions[pick(actions.length)])]) {
        if (action === 'reply') {
          const call = pending.splice(pick(Math.max(pending.length, 1)), 1)[0];
          if (call) {
            if (call.write || (call.version === newestRead && call.version > revision)) expected = call.labels;
            if (call.write) revision = version;
            await act(async () => call.finish());
          }
        }
        if (action === 'add' || action === 'remove') {
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'sample/repo#6');
            box.dispatchEvent(new Event('input', { bubbles: true }));
          });
          const button = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find(b => b.textContent === (action === 'add' ? 'Add' : 'Remove'));
          await act(async () => { button?.click(); button?.click(); });
        }
        if (action === 'event') {
          revision = version;
          await act(async () => fake.emit({ type: 'sessionrefs.changed', sessionId: 's' }));
        }
        if (action === 'tick') await act(async () => { vi.advanceTimersByTime(250); });
        expect(pending.filter(c => c.write).length, 'D2 at most one write').toBeLessThanOrEqual(1);
        const shown = [...document.querySelectorAll('[role=dialog] li')].map(li => li.querySelector('span')?.textContent);
        expect(shown, 'D3 rendered label count').toHaveLength(expected.length);
        const author = { user: 'added by you', agent: 'attached by the agent', scan: 'found in the transcript', pr_link: 'found in the transcript' };
        expect(shown, 'D1 and D3 rows equal the last accepted labels in order').toEqual(expected.map(label =>
          (label.refKind === 'pr' ? 'PR ' : '') + label.refKey + ' · ' + label.relation + ' · ' + author[label.addedBy]));
      }
    } finally { await act(async () => closeDialog()); await view.unmount(); }
  }
});
