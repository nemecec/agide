// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { FindingZone } from './FindingZone';
import { HunkHeaderZone } from './HunkHeaderZone';
import { hunkRecord, reportRecord } from './reviewFixtures';
import { StoredHunks } from './StoredHunks';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('HunkHeaderZone', () => {
  const hunk = hunkRecord(0, 2, ' a\n+b', { section: 'function save<script>', oldStart: 10, oldLines: 3, newStart: 12, newLines: 4 });
  const mount = async (extra: Partial<Parameters<typeof HunkHeaderZone>[0]> = {}) => {
    const onMarkSeen = vi.fn();
    rendered = await render(createElement(HunkHeaderZone, { hunk, seen: false, findingCount: 0, interactive: true, onMarkSeen, ...extra }));
    return onMarkSeen;
  };

  it('shows the @@ range, the escaped section, the state and a Mark seen button that marks', async () => {
    const onMarkSeen = await mount({ findingCount: 2 });
    const header = byId('review-hunk-header')!;
    expect(header.textContent, 'the range').toContain('@@ -10,3 +12,4 @@');
    expect(header.textContent, 'the section as characters').toContain('function save<script>');
    expect(document.querySelector('script'), 'no element came from the section').toBeNull();
    expect(header.textContent, 'the findings').toContain('2 findings');
    expect(header.getAttribute('aria-label'), 'a name for the group').toBe('Hunk 3, not seen');
    await click(byId('review-mark-hunk')!);
    expect(onMarkSeen, 'the click marks').toHaveBeenCalledTimes(1);
  });

  it('shows a bidirectional control in the section as an escape', async () => {
    await mount({ hunk: { ...hunk, section: 'save\u202Ename' } });
    const section = byId('review-hunk-header')!.querySelector('.review-hunk-section')!;
    expect(section.textContent, 'the control character shows as an escape').toBe('save\\u{202E}name');
  });

  it('shows a seen hunk without the button, and a closed changeset without it too', async () => {
    await mount({ seen: true });
    expect([byId('review-hunk-seen') !== null, byId('review-mark-hunk')], 'the chip and no button').toEqual([true, null]);
    await rendered!.unmount();
    await mount({ interactive: false });
    expect(byId('review-mark-hunk'), 'no marking on a closed changeset').toBeNull();
    expect(byId('review-hunk-unseen'), 'but the state shows').not.toBeNull();
  });

  it('leaves out an empty section and marks the current hunk', async () => {
    await mount({ hunk: { ...hunk, section: null }, current: true });
    expect(byId('review-hunk-header')!.getAttribute('data-current'), 'the current hunk').toBe('true');
    expect(byId('review-hunk-header')!.querySelector('.review-hunk-section'), 'no section').toBeNull();
  });
});

describe('FindingZone', () => {
  it('shows the title and the body as plain text with the author line', async () => {
    const finding = { ...reportRecord().findings[0]!, title: '<b>Empty</b>', body: 'Add a check\u202E' };
    rendered = await render(createElement(FindingZone, { finding, author: 'the reviewer agent' }));
    expect(byId('review-finding-zone')!.textContent, 'the title as characters').toContain('<b>Empty</b>');
    expect(document.querySelector('b'), 'no element came from the title').toBeNull();
    expect(byId('review-finding-zone')!.textContent, 'the override character is escaped').toContain('\\u{202E}');
    expect(byId('review-finding-zone')!.textContent, 'the author line').toContain('Text written by the reviewer agent');
  });
});

describe('StoredHunks', () => {
  it('shows each hunk body as text with its header and findings, and marks a hunk seen on request', async () => {
    const first = hunkRecord(0, 0, ' keep\n-<img src=x>\u202E\n+new');
    const second = hunkRecord(0, 1, '+tail');
    const onMarkSeen = vi.fn();
    rendered = await render(createElement(StoredHunks, { hunks: [first, second], seen: new Set([second.hunkHash]), findings: [{ ...reportRecord().findings[0]!, hunkHash: first.hunkHash }], interactive: true, onMarkSeen }));
    const bodies = [...document.querySelectorAll('[data-testid="review-stored-hunk"] pre')].map((body) => body.textContent);
    expect(bodies[0], 'the body as characters').toContain('-<img src=x>');
    expect(document.querySelector('img'), 'no element came from the body').toBeNull();
    expect(bodies[0], 'the override character is escaped').toContain('\\u{202E}');
    expect(document.querySelectorAll('[data-testid="review-finding"]'), 'the finding sits with its hunk').toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="review-mark-hunk"]'), 'only the unseen hunk can be marked').toHaveLength(1);
    await click(byId('review-mark-hunk')!);
    expect(onMarkSeen.mock.calls, 'the marked hunk').toEqual([[first]]);
  });
});
