// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CALL_ENDED_HINT, CALL_WAITS_HINT, OUTCOME_UNKNOWN_HINT, READ_ONLY_WRITE_HINT, SESSION_ENDED_TEXT, TARGET_MOVED_TEXT } from '../../../core/access/accessCard';
import { ACCESS_ITEM_ORIGIN, type AccessDetail, type AccessRequestRecord } from '../../../core/access/types';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { AccessRequestActions } from './AccessRequestActions';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

const item = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'r1',
  folderId: 'f1',
  folderRemoved: false,
  kind: 'approval',
  state: 'new',
  urgency: 'high',
  source: 'app',
  origin: ACCESS_ITEM_ORIGIN,
  sessionId: 's1',
  linkNodeId: 'leaf1',
  message: 'Build asks to change a note',
  textAuthor: 'app',
  payload: { action: 'note.change', targetKind: 'note', targetId: 'n1' },
  occurrences: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...patch,
});

const record = (patch: Partial<AccessRequestRecord> = {}): AccessRequestRecord => ({
  requestId: 'r1',
  sessionId: 's1',
  action: 'note.change',
  target: { kind: 'note', id: 'n1', nodeId: 'leaf1' },
  input: {},
  offered: ['once', 'session', 'always'],
  state: 'pending',
  performed: false,
  callState: 'waiting',
  delivery: 'none',
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-02T10:00:00.000Z',
  ...patch,
});

async function mount(rec: AccessRequestRecord, detail: AccessDetail, options: { status?: string; row?: ItemRow; decide?: unknown } = {}): Promise<void> {
  fake = installFakeApi({
    access_request_get: { record: rec, detail },
    session_get: { id: 's1', status: options.status ?? 'idle' },
    access_decide: options.decide ?? {},
    ui_focus_node: {},
  });
  rendered = await render(createElement(AccessRequestActions, { item: options.row ?? item() }));
}

const decideCalls = () => fake.invoke.mock.calls.filter(([id]) => id === 'access_decide').map(([, input]) => input);

describe('AccessRequestActions', () => {
  it('names omitted lines and downloads the entire proposal without a linked node', async () => {
    const after = 'new\n'.repeat(10000);
    const { linkNodeId: _link, ...unlinked } = item();
    await mount(record(), { targetTitle: 'Large change', diff: { before: 'old\n'.repeat(10000), after } }, { row: unlinked });
    expect(byId('access-diff')?.querySelectorAll('[data-line]').length).toBe(0);
    expect(byId('access-diff-omitted')?.textContent).toContain('Could not compare the texts');
    expect(byId('access-diff-omitted')?.textContent).toContain('Approval applies to the whole change');
    const create = vi.fn(() => 'blob:proposal');
    const previous = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = vi.fn();
    URL.createObjectURL = create;
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      await click(byId('access-download-after')!);
      expect(create.mock.calls.length).toBe(1);
      const blob = (create.mock.calls as unknown as [[Blob]])[0][0];
      const text = await new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
      expect(text).toBe(after);
      expect(anchor).toHaveBeenCalled();
    } finally { URL.createObjectURL = previous; anchor.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      URL.revokeObjectURL = revoke; }
  });

  it('renders nothing for an item of another origin', async () => {
    fake = installFakeApi({});
    rendered = await render(createElement(AccessRequestActions, { item: item({ origin: 'browser:approval' }) }));
    expect(rendered.container.childElementCount, 'no card part for other items').toBe(0);
    expect(fake.invoke, 'no request is read').not.toHaveBeenCalled();
  });

  it('shows the app title and the target, path and diff as plain text with hidden characters escaped', async () => {
    const title = 'Plan ‮gnp.exe‬ <b>bold</b>';
    await mount(record(), { targetTitle: title, path: 'docs/\u0007a.md', diff: { before: 'keep\nold <i>x</i>', after: 'keep\nnew ​ line', revision: 7 } });
    expect(byId('access-title')?.textContent, 'the title line is app text').toBe('The agent asks to change this note.');
    expect(byId('access-target')?.textContent, 'the bidi overrides show as escapes and the markup as text').toBe('Plan \\u{202E}gnp.exe\\u{202C} <b>bold</b>');
    expect(byId('access-target')?.querySelector('b'), 'no element from the title').toBeNull();
    expect(byId('access-path')?.textContent, 'a control character in the path shows as an escape').toBe('docs/\\u{0007}a.md');
    const lines = [...(byId('access-diff')?.querySelectorAll<HTMLElement>('[data-line]') ?? [])].map((line) => [line.dataset['line'], line.textContent]);
    expect(lines, 'a unified diff with marks and escapes').toEqual([
      ['same', '  keep'],
      ['removed', '- old <i>x</i>'],
      ['added', '+ new \\u{200B} line'],
    ]);
    expect(byId('access-diff')?.querySelector('i'), 'no element from the diff').toBeNull();
    expect(byId('access-call')?.textContent, 'the call still waits').toBe(CALL_WAITS_HINT);
  });

  it('allows once, for the session and always with the revision the diff was shown against', async () => {
    await mount(record(), { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 7 } });
    await click(byId('access-allow-once')!);
    await click(byId('access-allow-session')!);
    await click(byId('access-allow-always')!);
    expect(decideCalls(), 'each scope with the revision').toEqual([
      { requestId: 'r1', decision: 'once', expectedRevision: 7 },
      { requestId: 'r1', decision: 'session', expectedRevision: 7 },
      { requestId: 'r1', decision: 'always', expectedRevision: 7 },
    ]);
    expect(byId('access-allow-always')?.textContent, 'the always button names the target kind').toBe('Allow always for this note');
    expect(byId('access-always-hint')?.textContent, 'the hint names the setting it changes').toContain('agent writes to apply');
    expect(byId('access-session-hint')?.textContent, 'the session hint says later edits apply without a card').toContain('edits included');
  });

  it('denies with the message the user typed and without one', async () => {
    await mount(record(), { targetTitle: 'Plan' });
    await click(byId('access-deny')!);
    await setValue(document.querySelector('[data-testid="access-deny-message"]') as HTMLTextAreaElement, '  Not this note  ');
    await click(byId('access-deny')!);
    expect(decideCalls(), 'a plain deny, then one with the trimmed message').toEqual([
      { requestId: 'r1', decision: 'deny' },
      { requestId: 'r1', decision: 'deny', message: 'Not this note' },
    ]);
  });

  it('shows once and always only for a session without a running process, and the end of the call', async () => {
    await mount(record({ callState: 'returned' }), { targetTitle: 'Plan' }, { status: 'exited' });
    expect(byId('access-allow-session'), 'no session scope for an exited session').toBeNull();
    expect(byId('access-allow-once'), 'once').not.toBeNull();
    expect(byId('access-allow-always'), 'always').not.toBeNull();
    expect(byId('access-call')?.textContent, 'the agent is told later').toBe(CALL_ENDED_HINT);
    await act(async () => fake.emit({ type: 'session.status_changed', session: { id: 's1', status: 'idle' } as never, previous: 'exited' }));
    expect(byId('access-allow-session'), 'the session runs again').not.toBeNull();
  });

  it('says that the outcome is unknown when an earlier allow started the action, and says it for no other request', async () => {
    await mount(record({ performed: true }), { targetTitle: 'Plan' });
    expect(byId('access-outcome-unknown')?.textContent).toBe(OUTCOME_UNKNOWN_HINT);
    expect(byId('access-allow-once'), 'the user can answer').not.toBeNull();
    await rendered?.unmount();
    await mount(record(), { targetTitle: 'Plan' });
    expect(byId('access-outcome-unknown')).toBeNull();
  });

  it('does not call the allow that runs an earlier one', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await mount(record(), { targetTitle: 'Plan' }, { decide: () => held.then(() => ({ ok: false, error: { code: 'failed', message: 'The action ran' } })) });
    fake.respond('access_request_get', { record: record({ performed: true, callState: 'returned' }), detail: { targetTitle: 'Plan' } });
    await click(byId('access-allow-once')!);
    await act(async () => fake.emit({ type: 'access.request_changed', requestId: 'r1', state: 'pending', callState: 'returned', delivery: 'none' }));
    expect(byId('access-call')?.textContent, 'the card has read the request again').toBe(CALL_ENDED_HINT);
    expect(byId('access-outcome-unknown')).toBeNull();
    await act(async () => release());
    expect(byId('access-outcome-unknown'), 'the outcome was not stored').not.toBeNull();
  });

  it('shows only the offered scopes and says when a write goes into a read-only mount', async () => {
    await mount(record({ action: 'mount.write', target: { kind: 'mount', id: 'm1', nodeId: 'leaf1' }, offered: ['once'] }), { targetTitle: 'Repo', path: 'src/a.ts', diff: { before: '', after: 'x', sha256: null } });
    expect(byId('access-allow-session'), 'no session scope offered').toBeNull();
    expect(byId('access-allow-always'), 'no always offered').toBeNull();
    expect(byId('access-read-only')?.textContent, 'the read-only write hint').toBe(READ_ONLY_WRITE_HINT);
    expect(byId('access-open')?.textContent, 'a mount target opens a file').toBe('Open file');
    await click(byId('access-allow-once')!);
    expect(decideCalls(), 'the hash of a new file is carried back as null').toEqual([{ requestId: 'r1', decision: 'once', expectedSha256: null }]);
  });

  it('lists the notes of a removal from app facts with the title as data, and carries the digest back', async () => {
    await mount(record({ action: 'note.remove', offered: ['once'] }), { targetTitle: 'Folder', items: [{ title: 'A‮', bytes: 2048, createdBy: 'agent', changedAt: '2026-12-01T09:00:00.000Z' }], digest: 'd9' });
    expect(all('access-item').map((entry) => entry.textContent?.split(',').slice(0, 3).join(',')), 'title escaped, size and creator').toEqual(['A\\u{202E}, 2.0 KB, created by an agent']);
    await click(byId('access-allow-once')!);
    expect(decideCalls(), 'the digest of the list').toEqual([{ requestId: 'r1', decision: 'once', expectedDigest: 'd9' }]);
  });

  it('loads the new detail when the target moved on, and shows other failures', async () => {
    await mount(record(), { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 7 } }, { decide: { ok: false, error: { code: 'refused', message: 'moved' } } });
    fake.respond('access_request_get', { record: record(), detail: { targetTitle: 'Plan', diff: { before: 'a', after: 'c', revision: 8 } } });
    await click(byId('access-allow-once')!);
    expect(byId('access-failure')?.textContent, 'the card says the target changed').toBe(TARGET_MOVED_TEXT);
    expect(byId('access-diff')?.textContent, 'the new diff is shown').toContain('+ c');
    fake.respond('access_decide', { ok: false, error: { code: 'failed', message: 'the request is decided already' } });
    await click(byId('access-allow-once')!);
    expect(byId('access-failure')?.textContent, 'another failure shows its message').toBe('the request is decided already');
    expect(decideCalls().at(-1), 'the second try carries the new revision').toMatchObject({ expectedRevision: 8 });
  });

  it('says that the session ended when a session grant is refused because its process ended after the card showed', async () => {
    await mount(record(), { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 7 } }, { decide: { ok: false, error: { code: 'refused', message: 'a session without a running process takes no session grant' } } });
    fake.respond('session_get', { id: 's1', status: 'exited' });
    await click(byId('access-allow-session')!);
    expect(byId('access-failure')?.textContent, 'the card names the ended session, not a moved target').toBe(SESSION_ENDED_TEXT);
    expect(byId('access-allow-session'), 'the session scope is no longer offered').toBeNull();
    expect(byId('access-allow-once'), 'once is still offered').not.toBeNull();
  });

  it('says that the target moved when a once decision is refused although the session has ended meanwhile', async () => {
    await mount(record(), { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 7 } }, { decide: { ok: false, error: { code: 'refused', message: 'the target changed since the card showed it' } } });
    fake.respond('session_get', { id: 's1', status: 'exited' });
    await click(byId('access-allow-once')!);
    expect(byId('access-failure')?.textContent, 'a refused once decision names the moved target, not the ended session').toBe(TARGET_MOVED_TEXT);
  });

  it('treats a session answer without a value as a session without a running process', async () => {
    await mount(record(), { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 7 } }, { decide: { ok: false, error: { code: 'refused', message: 'refused' } } });
    fake.respond('session_get', () => undefined);
    await click(byId('access-allow-once')!);
    expect(byId('access-failure')?.textContent, 'the refusal is still explained').toBe(TARGET_MOVED_TEXT);
    expect(byId('access-allow-session'), 'no session scope without a session answer').toBeNull();
  });

  it('opens the target and hides the buttons once the request is decided', async () => {
    await mount(record(), { targetTitle: 'Plan' });
    await click(byId('access-open')!);
    expect(fake.invoke.mock.calls.some(([id, input]) => id === 'ui_focus_node' && (input as { nodeId: string }).nodeId === 'leaf1'), 'the linked leaf is focused').toBe(true);
    fake.respond('access_request_get', { record: record({ state: 'allowed', scope: 'once' }), detail: { targetTitle: 'Plan' } });
    await act(async () => fake.emit({ type: 'access.request_changed', requestId: 'r1', state: 'allowed', callState: 'returned', delivery: 'in_call' }));
    expect(byId('access-request'), 'a decided request shows no buttons').toBeNull();
  });

  it('shows a label proposal with the reference, the relation and the session title as plain text, and offers Allow once and Deny', async () => {
    const proposal = record({ action: 'session.label', target: { kind: 'session', id: 's1', nodeId: 'leaf1' }, offered: ['once'], input: { ref: 'sample/repo#7', relation: 'review' } });
    await mount(proposal, { targetTitle: 'Shed <b>x</b> \u202Egnp.exe', label: { ref: 'sample/repo#7', relation: 'review' } });
    expect(byId('access-title')?.textContent, 'the title line is app text').toBe('The agent proposes a label on its own session.');
    expect(byId('access-label')?.textContent, 'the reference and the relation as the chip of the tree row reads them').toBe('PR sample/repo#7 · review');
    expect(byId('access-target')?.textContent, 'the title of the session is text with the override escaped').toBe('Shed <b>x</b> \\u{202E}gnp.exe');
    expect(byId('access-target')?.querySelector('b'), 'no element comes from the title').toBeNull();
    expect(byId('access-allow-once'), 'Allow once').not.toBeNull();
    expect(byId('access-deny'), 'Deny').not.toBeNull();
    expect(byId('access-allow-session'), 'no session scope').toBeNull();
    expect(byId('access-allow-always'), 'no always scope').toBeNull();
    expect(byId('access-open')?.textContent, 'the link opens the session').toBe('Open session');
    await click(byId('access-open')!);
    expect(fake.invoke.mock.calls.some(([id, input]) => id === 'ui_focus_node' && (input as { nodeId: string }).nodeId === 'leaf1'), 'the leaf of the session is focused').toBe(true);
    await click(byId('access-allow-once')!);
    expect(decideCalls(), 'the decision carries nothing from the detail').toEqual([{ requestId: 'r1', decision: 'once' }]);
  });

  it('escapes hidden characters in the reference of a label proposal and shows none for another action', async () => {
    await mount(record({ action: 'session.label', target: { kind: 'session', id: 's1', nodeId: 'leaf1' }, offered: ['once'] }), { targetTitle: 'Shed', label: { ref: 'a/b#1\u0007', relation: 're\u202Eview' } });
    expect(byId('access-label')?.textContent, 'control and bidirectional characters show as escapes').toBe('PR a/b#1\\u{0007} · re\\u{202E}view');
    await rendered?.unmount();
    await mount(record(), { targetTitle: 'Plan' });
    expect(byId('access-label'), 'a note request has no label line').toBeNull();
  });

  describe('a message to a task session', () => {
    const reach = (patch: Partial<AccessRequestRecord> = {}): AccessRequestRecord =>
      record({ action: 'message.reach', target: { kind: 'session', id: 't1', nodeId: 'leaf2' }, input: { messageId: 'msg_1', subject: 's', body: 'b' }, ...patch });
    const message = { fromTitle: 'Agent <i>one</i> \u202Eexe', subject: 'Status\u0007 now', body: 'first line\nsecond <b>line</b>\u200B\ttab' };

    it('shows the sender, the subject and the body inside a block labelled Message, as plain text with hidden characters escaped, and keeps line breaks of the body', async () => {
      await mount(reach(), { targetTitle: 'Task <u>one</u>', message });
      const block = byId('access-message');
      expect(block?.getAttribute('aria-label'), 'the block is named for the reader of the card').toBe('Message');
      expect(byId('access-message-label')?.textContent, 'the visible label is app text outside the block').toBe('Message');
      expect(block?.contains(byId('access-message-label') ?? null), 'the label is not part of the block').toBe(false);
      for (const id of ['access-message-from', 'access-message-subject', 'access-message-body']) expect(block?.contains(byId(id) ?? null), `${id} is inside the block`).toBe(true);
      expect(block?.querySelectorAll('[data-testid]').length, 'only the three lines of the message are inside').toBe(3);
      expect(block?.getAttribute('style'), 'the block is framed with the inset surface of the diff block').toContain('--agide-surface-inset');
      expect(byId('access-message-body')?.getAttribute('style'), 'the body is set in the mono font like a diff').toContain('--agide-font-mono');
      expect(byId('access-title')?.textContent, 'the title line is app text').toBe('The agent asks to message a task session it started.');
      expect(byId('access-target')?.textContent, 'the task session title is text').toBe('Task <u>one</u>');
      expect(byId('access-message-from')?.textContent, 'the title of the sender with the override escaped').toBe('From: Agent <i>one</i> \\u{202E}exe');
      expect(byId('access-message-subject')?.textContent, 'a control character in the subject shows as an escape').toBe('Subject: Status\\u{0007} now');
      expect(byId('access-message-body')?.textContent, 'the body keeps its line break and tab and escapes the zero-width character').toBe('first line\nsecond <b>line</b>\\u{200B}\ttab');
      for (const id of ['access-target', 'access-message-from', 'access-message-subject', 'access-message-body']) {
        expect(byId(id)?.querySelector('i, b, u'), `no element comes from the text of ${id}`).toBeNull();
      }
      expect(byId('access-open')?.textContent, 'the link opens the session').toBe('Open session');
    });

    it('shows no message block for another action', async () => {
      await mount(record(), { targetTitle: 'Plan' });
      for (const id of ['access-message', 'access-message-label', 'access-message-from', 'access-message-subject', 'access-message-body']) expect(byId(id), `${id} belongs to a message request`).toBeNull();
    });

    it('offers once, for the session and always, with the always button naming the setting it changes and the hints below', async () => {
      await mount(reach(), { targetTitle: 'Task one', message });
      expect(byId('access-allow-once')?.textContent, 'once').toBe('Allow once');
      expect(byId('access-allow-session')?.textContent, 'session').toBe('Allow for this session');
      expect(byId('access-allow-always')?.textContent, 'always changes the setting of every swarm').toBe('Always allow swarm agents to message the tasks they start');
      expect(byId('access-session-hint')?.textContent, 'the grant ends with the run of the agent or the task session').toContain('until this run of the agent ends or the task session ends');
      expect(byId('access-always-hint')?.textContent, 'the setting').toContain('without asking');
      expect(byId('access-deny'), 'deny').not.toBeNull();
    });

    it('carries only the decision back, whichever scope the user picks, and carries no text of the message', async () => {
      await mount(reach(), { targetTitle: 'Task one', message });
      await click(byId('access-allow-once')!);
      await click(byId('access-allow-session')!);
      await click(byId('access-allow-always')!);
      expect(decideCalls(), 'the three scopes with no expected values').toEqual([
        { requestId: 'r1', decision: 'once' },
        { requestId: 'r1', decision: 'session' },
        { requestId: 'r1', decision: 'always' },
      ]);
    });

    it('disables every button while a decision is pending and enables them when it ends', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await mount(reach(), { targetTitle: 'Task one', message }, { decide: () => held.then(() => ({})) });
      const pending = click(byId('access-allow-always')!);
      await act(async () => undefined);
      for (const id of ['access-allow-once', 'access-allow-session', 'access-allow-always', 'access-deny']) expect((byId(id) as HTMLButtonElement).disabled, `${id} while the decision runs`).toBe(true);
      release();
      await pending;
      for (const id of ['access-allow-once', 'access-allow-session', 'access-allow-always', 'access-deny']) expect((byId(id) as HTMLButtonElement).disabled, `${id} after the decision`).toBe(false);
    });
  });

  it('says when the request cannot be read', async () => {
    fake = installFakeApi({ access_request_get: { ok: false, error: { code: 'not_found', message: 'no access request r1' } }, session_get: { id: 's1', status: 'idle' } });
    rendered = await render(createElement(AccessRequestActions, { item: item() }));
    expect(byId('access-unreadable')?.textContent, 'the failure is shown').toContain('no access request r1');
  });
});

it('shows assistant identity and standing-instruction warning and requires a full preferences preview', async () => {
  await mount(record(), { targetTitle: 'Preferences', preferences: { sessionId: 's\u202e1' }, digest: 'selection' });
  expect(rendered!.container.textContent, 'fixed assistant proposer and escaped id').toContain('Proposed by Assistant · s\\u{202E}1');
  expect(rendered!.container.textContent, 'standing instruction warning').toContain('Accepting makes these words standing instructions for the assistant. Check any words copied from a reader or page.');
  expect((byId('access-allow-once') as HTMLButtonElement).disabled, 'missing diff disables acceptance').toBe(true);
  expect(byId('access-allow-session'), 'preferences offer no session scope').toBeNull();
  expect((byId('access-deny') as HTMLButtonElement).disabled, 'denial remains available').toBe(false);
});
it('ignores obsolete preference detail responses and accepts only the fresh complete preview', async () => {
  await mount(record(), { targetTitle: 'Preferences', preferences: { sessionId: 's1' }, diff: { before: 'a', after: 'b', revision: 1 }, digest: 'old' });
  const replies: ((value: unknown) => void)[] = [];
  fake.respond('access_request_get', () => new Promise(resolve => { replies.push(resolve); }));
  await act(async () => fake.emit({ type: 'access.request_changed', requestId: 'r1', state: 'pending', callState: 'waiting', delivery: 'none' }));
  expect((byId('access-allow-once') as HTMLButtonElement).disabled, 'refresh disables old preview').toBe(true);
  await act(async () => fake.emit({ type: 'access.request_changed', requestId: 'r1', state: 'pending', callState: 'waiting', delivery: 'none' }));
  await act(async () => replies[1]!({ record: record(), detail: { targetTitle: 'Preferences', preferences: { sessionId: 's1' }, diff: { before: 'a', after: 'fresh\u200b', revision: 2 }, digest: 'fresh' } }));
  await act(async () => replies[0]!({ record: record(), detail: { targetTitle: 'Preferences', preferences: { sessionId: 's1' }, diff: { before: 'a', after: 'obsolete', revision: 1 }, digest: 'old' } }));
  expect(byId('access-diff')?.textContent, 'fresh escaped text remains displayed').toContain('fresh\\u{200B}');
  await click(byId('access-allow-once')!);
  expect(decideCalls(), 'decision carries fresh revision and ids token').toEqual([{ requestId: 'r1', decision: 'once', expectedRevision: 2, expectedDigest: 'fresh' }]);
});

it.each([
  ['conflict', 'These changes conflict. Decide the changes one by one in the note.'],
  ['session_ended', 'The assistant that proposed this has ended. Ask the current assistant to propose this change again.'],
  [undefined, 'The preview cannot be read. Try again.'],
] as const)('explains preferences refusal %s and permits denial', async (refusal, sentence) => {
  await mount(record({ callState: 'returned', delivery: refusal === 'session_ended' ? 'failed' : 'none' }), { targetTitle: 'Preferences', preferences: { sessionId: 's1', ...(refusal ? { refusal } : {}) } });
  expect(byId('access-preferences-refusal')?.textContent, 'the refusal has its specific explanation').toBe(sentence);
  expect((byId('access-allow-once') as HTMLButtonElement).disabled, 'unavailable preview cannot be accepted').toBe(true);
  expect((byId('access-deny') as HTMLButtonElement).disabled, 'denial is enabled in every refusal state').toBe(false);
  expect(byId('access-call')?.textContent, 'an ended preferences session makes no promise of applying a decision').toBe(refusal === 'session_ended' ? undefined : CALL_ENDED_HINT);
  await click(byId('access-deny')!);
  expect(decideCalls(), 'denial works without preview tokens').toEqual([{ requestId: 'r1', decision: 'deny' }]);
});


it('warns about hidden characters in omitted text beside the downloads', async () => {
  await mount(record(), { targetTitle: 'Change', diff: { before: 'old\n'.repeat(10000), after: 'new\n'.repeat(10000) + '\u202e' } });
  expect(byId('access-diff-omitted')?.textContent).toContain('hidden or direction characters');
  expect(byId('access-diff-omitted')?.textContent).toContain('Downloads contain the original characters');
});

it('labels equal texts on the card', async () => {
  await mount(record(), { targetTitle: 'Change', diff: { before: 'same', after: 'same' } });
  expect(rendered?.container.textContent).toContain('The texts are equal');
});


it('shows the complete preferences text beyond the ordinary preview limit', async () => {
  const before = Array.from({ length: 300 }, (_, index) => `line ${index}`).join('\n');
  const after = before + '\nproposed\u200b';
  await mount(record(), { targetTitle: 'Preferences', preferences: { sessionId: 's1' }, diff: { before, after, revision: 3 }, digest: 'selection' });
  expect(byId('access-diff')?.querySelectorAll('[data-line]')).toHaveLength(301);
  expect(byId('access-diff')?.textContent).toContain('line 0');
  expect(byId('access-diff')?.textContent).toContain('proposed\\u{200B}');
  expect(byId('access-diff-omitted')).toBeNull();
  await click(byId('access-allow-once')!);
  expect(decideCalls()).toEqual([{ requestId: 'r1', decision: 'once', expectedRevision: 3, expectedDigest: 'selection' }]);
});
