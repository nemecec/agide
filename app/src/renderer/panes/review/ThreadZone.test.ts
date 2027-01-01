// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { flush, render, renderHook, type Rendered } from '../../testing/render';
import { agentMessage, snapshotRecord, threadRecord, userMessage } from './reviewFixtures';
import { dismissUnstored, useUnstoredComments } from './unstoredComments';
import { ThreadZone, type ActionResult, type ThreadAction, type ThreadZoneProps } from './ThreadZone';

let rendered: Rendered | undefined;
const onLeave = vi.fn();
const results: ActionResult[] = [];
const onAction = vi.fn(async (_action: ThreadAction): Promise<ActionResult> => results.shift() ?? { ok: true, thread: undefined });

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  onAction.mockClear();
  onLeave.mockClear();
  results.length = 0;
});

const mount = async (thread = threadRecord(), extra: Partial<ThreadZoneProps> = {}) => {
  rendered = await render(createElement(ThreadZone, { thread, interactive: true, agent: 'worker', onAction, onLeave, ...extra }));
};
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = (id: string) => byId(id)?.textContent ?? '';
const box = () => byId('review-thread-text') as HTMLTextAreaElement | null;
const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const sent = threadRecord({ state: 'sent' }).messages[0]!;

describe('a message that is refused after the zone is gone', () => {
  it('names the lines and the agent for the notice of the pane', async () => {
    await mount();
    await setValue(box()!, 'A late thought');
    results.push({ ok: false, message: 'the message was sent already' });
    await rendered!.unmount();
    rendered = undefined;
    await flush();
    const kept = await renderHook(useUnstoredComments);
    try {
      expect(kept.current().map(({ place, text: body }) => [place, body])).toEqual([['src/form.ts:11 in the work of worker', 'A late thought']]);
    } finally {
      await act(async () => kept.current().forEach((comment) => dismissUnstored(comment.id)));
      await kept.unmount();
    }
  });
});

describe('the messages', () => {
  it('shows each message with its author line, the chip of an agent reply and the state of a message of the user', async () => {
    await mount(threadRecord({ messages: [sent, agentMessage({ replyState: 'question', body: 'Which name?' })] }));
    const lines = [...document.querySelectorAll('[data-testid="review-thread-message"]')];
    expect(lines.map((line) => line.getAttribute('data-author')), 'in order').toEqual(['user', 'agent']);
    expect(lines[0]!.textContent, 'the user is "You" with the state of the message').toContain('You');
    expect(lines[0]!.textContent, 'sent').toContain('Sent');
    expect(lines[1]!.textContent, 'the agent is named, its text is marked as written by it').toContain('worker replied');
    expect(lines[1]!.textContent, 'the reply chip').toContain('Question');
    expect(lines[1]!.textContent, 'the marking').toContain('Text written by the agent');
  });

  it('shows agent text as text with escapes, never as markup', async () => {
    await mount(threadRecord({ messages: [sent, agentMessage({ body: '<img src=x onerror=alert(1)>\u202E end' })] }), { agent: '<b>w</b>' });
    expect(document.querySelector('img'), 'no element came from the reply').toBeNull();
    expect(document.querySelector('b'), 'no element came from the agent name').toBeNull();
    expect(rendered!.container.textContent, 'the override character is escaped').toContain('\\u{202E}');
    expect(rendered!.container.textContent, 'the markup shows as characters').toContain('<img src=x onerror=alert(1)>');
  });

  it('names the state of the thread and says where it points when asked to', async () => {
    await mount(threadRecord({ level: 'file' }), { showPlace: true });
    expect(text('review-thread-state'), 'a draft thread').toBe('Draft');
    expect(byId('review-thread')!.textContent, 'the place').toContain('src/form.ts');
    await rendered!.unmount();
    await mount(threadRecord({ resolved: true, messages: [sent] }));
    expect(text('review-thread-state'), 'a resolved thread').toBe('Resolved');
  });
});

describe('the anchor', () => {
  it('says that a moved thread follows the code, and shows where it was', async () => {
    await mount(threadRecord({ anchorState: 'moved', snapshot: snapshotRecord(), previousSnapshot: snapshotRecord({ lines: [{ number: 3, mark: '+', text: 'older line', selected: true }] }) }));
    expect(text('review-thread-anchor'), 'the chip').toBe('Moved');
    expect(byId('review-thread')!.textContent, 'the note').toContain('The code moved');
    expect(text('review-thread-context'), 'the earlier lines').toContain('older line');
  });

  it('says that the code changed under an outdated thread and offers to keep it as a file comment', async () => {
    await mount(threadRecord({ anchorState: 'outdated' }));
    expect(text('review-thread-outdated'), 'the notice').toBe('The code changed here; this comment no longer points at it.');
    await click(byId('review-thread-to-file')!);
    expect(onAction.mock.calls.map(([action]) => action), 'the action').toEqual([{ action: 'to_file', threadId: 'th_000000000001' }]);
  });

  it('offers no file comment for an outdated thread that is not on lines', async () => {
    await mount(threadRecord({ anchorState: 'outdated', level: 'file' }));
    expect(byId('review-thread-to-file'), 'a file thread has nothing to turn into').toBeNull();
  });
});

describe('what the agent will see', () => {
  it('lists the code of the snapshot with the selected lines marked, and the symbol and how it was found', async () => {
    await mount(threadRecord({ snapshot: snapshotRecord() }));
    const context = text('review-thread-context');
    expect(context, 'the symbol with the way it was found').toContain('In function save, found by a text rule.');
    expect(context, 'the hunk header').toContain('@@ -10,3 +10,4 @@ function save');
    expect(context, 'the selected line is marked').toContain('> 11 + new line');
  });

  it('says so when there is no code context yet or no lines to take it from', async () => {
    await mount(threadRecord());
    expect(text('review-thread-context'), 'a line thread without a snapshot').toContain('No code context is stored for this comment yet');
    await rendered!.unmount();
    await mount(threadRecord({ level: 'changeset' }));
    expect(text('review-thread-context'), 'a thread on the whole changeset').toContain('names no lines');
  });

  it('says how many selected lines were left out of a long range', async () => {
    await mount(threadRecord({ snapshot: snapshotRecord({ elided: 12, symbol: undefined }) }));
    expect(text('review-thread-context'), 'the elided lines and no symbol').toContain('12 selected lines in the middle are left out');
  });
});

describe('the draft message', () => {
  it('opens the composer with the text of the draft, and stores a change a second later as an edit of that message', async () => {
    await mount();
    expect(box()!.value, 'the draft text').toBe('Why not trim first?');
    await setValue(box()!, 'Why not trim first, then check?');
    await tick(1_100);
    expect(onAction.mock.calls.map(([action]) => action), 'an edit of the draft message').toEqual([{ action: 'edit', threadId: 'th_000000000001', messageId: 'tm_000000000001', body: 'Why not trim first, then check?' }]);
  });

  it('saves at once with Cmd+Enter', async () => {
    await mount();
    await setValue(box()!, 'Now');
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    expect(onAction, 'saved without waiting').toHaveBeenCalledTimes(1);
  });

  it('shows the failure of a store and keeps the text', async () => {
    results.push({ ok: false, message: 'the message was sent already' });
    await mount();
    await setValue(box()!, 'Changed');
    await tick(1_100);
    expect(rendered!.container.textContent, 'the refusal shows under the text').toContain('the message was sent already');
    expect(box()!.value, 'the text stays').toBe('Changed');
  });

  it('closes an empty reply composer on Escape and offers Reply again', async () => {
    await mount(threadRecord({ state: 'sent', messages: [sent, agentMessage()] }));
    await click(byId('review-thread-reply')!);
    expect(box(), 'the composer is open').not.toBeNull();
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(box(), 'Escape closes the reply composer').toBeNull();
    expect(byId('review-thread-reply'), 'and the Reply button is back').not.toBeNull();
    expect(onLeave, 'the focus goes back to the diff').toHaveBeenCalledTimes(1);
  });

  it('keeps an unsaved reply editable when Escape receives a refusal', async () => {
    await mount(threadRecord({ state: 'sent', messages: [sent, agentMessage()] }));
    await click(byId('review-thread-reply')!);
    await setValue(box()!, 'Keep this reply');
    results.push({ ok: false, message: 'The store is unavailable' });
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(box()?.value).toBe('Keep this reply');
    expect(onLeave, 'the focus goes back to the diff in any case').toHaveBeenCalledTimes(1);
    expect(rendered!.container.textContent).toContain('The store is unavailable');
  });

  it('closes an empty reply on Escape also when the last action of the thread was refused', async () => {
    results.push({ ok: false, message: 'The store is unavailable' });
    await mount(threadRecord({ state: 'sent', messages: [sent, agentMessage()] }));
    await click(byId('review-thread-resolve')!);
    await click(byId('review-thread-reply')!);
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(box()).toBeNull();
  });

  it('does not bring back a reply that Delete took while its composer held unsaved text', async () => {
    const reply = userMessage({ id: 'tm_00000000000a', body: 'Thanks' });
    results.push({ ok: true, thread: threadRecord({ state: 'sent', messages: [sent, agentMessage()] }) });
    await mount(threadRecord({ messages: [sent, agentMessage(), reply] }));
    await setValue(box()!, 'Thanks, but');
    await click(byId('review-thread-delete')!);
    await tick(2_000);
    expect(onAction.mock.calls.map(([action]) => action.action), 'the text typed before Delete is not stored after it').toEqual(['delete_message']);
    await click(byId('review-thread-reply')!);
    await setValue(box()!, 'A new reply');
    await tick(1_100);
    expect(onAction.mock.calls.at(-1)![0], 'a new reply is stored').toEqual({ action: 'reply', threadId: 'th_000000000001', body: 'A new reply' });
  });

  it('sends nothing for a thread that Delete took whole', async () => {
    await mount();
    await setValue(box()!, 'Typed just before Delete');
    await click(byId('review-thread-delete')!);
    await rendered!.unmount();
    rendered = undefined;
    expect(onAction.mock.calls.map(([action]) => action.action)).toEqual(['delete']);
  });

  it('hands the focus back to the diff on Escape', async () => {
    await mount();
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(onLeave, 'the diff takes the focus').toHaveBeenCalledTimes(1);
  });

  it('stores the text typed in the last second on Escape and shows it still, since it is stored', async () => {
    await mount();
    await setValue(box()!, 'Typed just before Escape');
    await act(async () => void box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await tick(0);
    expect(onAction.mock.calls.map(([action]) => (action as { body?: string }).body), 'one edit with the whole text').toEqual(['Typed just before Escape']);
    expect(box()!.value, 'the text area shows what was stored').toBe('Typed just before Escape');
    expect(onLeave, 'and the focus goes back').toHaveBeenCalledTimes(1);
  });

  it('follows a text that is stored elsewhere, and keeps what the user has typed over it', async () => {
    const draft = (body: string) => createElement(ThreadZone, { thread: threadRecord({ messages: [userMessage({ body })] }), interactive: true, agent: 'worker', onAction, onLeave });
    rendered = await render(draft('One'));
    await rendered.rerender(draft('One, two'));
    expect(box()!.value, 'the text area shows what is stored').toBe('One, two');
    await setValue(box()!, 'Mine');
    await rendered.rerender(draft('One, two, three'));
    expect(box()!.value, 'typed text is not replaced').toBe('Mine');
  });

  it('drops the text typed since the last store on Cancel and shows the stored text', async () => {
    await mount();
    const stored = box()!.value;
    await setValue(box()!, 'Typed and dropped');
    await click(byId('review-thread-cancel')!);
    await tick(2_000);
    expect(onAction, 'nothing was stored').not.toHaveBeenCalled();
    expect(box()!.value, 'the text area is back to the stored draft').toBe(stored);
  });
});

describe('a reply', () => {
  const sentThread = () => threadRecord({ state: 'sent', messages: [sent, agentMessage()] });

  it('opens an empty composer from Reply, creates the draft message at the first store and edits it after that', async () => {
    const after = threadRecord({ messages: [sent, agentMessage(), userMessage({ id: 'tm_00000000000a', body: 'Thanks' })] });
    results.push({ ok: true, thread: after });
    await mount(sentThread());
    expect(box(), 'no composer before Reply').toBeNull();
    await click(byId('review-thread-reply')!);
    expect(box()!.value, 'an empty composer').toBe('');
    await setValue(box()!, 'Thanks');
    await tick(1_100);
    await setValue(box()!, 'Thanks, and one more thing');
    await tick(1_100);
    expect(onAction.mock.calls.map(([action]) => action), 'a reply first, then an edit of the message it created').toEqual([
      { action: 'reply', threadId: 'th_000000000001', body: 'Thanks' },
      { action: 'edit', threadId: 'th_000000000001', messageId: 'tm_00000000000a', body: 'Thanks, and one more thing' },
    ]);
  });

  it('runs two stores one after the other, so a slow first call cannot create two drafts', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => void (release = resolve));
    onAction.mockImplementationOnce(async () => {
      await slow;
      return { ok: true, thread: threadRecord({ messages: [sent, agentMessage(), userMessage({ id: 'tm_00000000000a', body: 'One' })] }) };
    });
    await mount(sentThread());
    await click(byId('review-thread-reply')!);
    await setValue(box()!, 'One');
    await tick(1_100);
    await setValue(box()!, 'One two');
    await tick(1_100);
    expect(onAction, 'the second store waits for the first').toHaveBeenCalledTimes(1);
    release();
    await tick(10);
    expect(onAction.mock.calls.map(([action]) => action.action), 'then it edits').toEqual(['reply', 'edit']);
  });

  it('closes the composer on Cancel and asks nothing', async () => {
    await mount(sentThread());
    await click(byId('review-thread-reply')!);
    await click(byId('review-thread-cancel')!);
    expect([box(), onAction.mock.calls.length, onLeave.mock.calls.length], 'no composer, no call, the focus goes back').toEqual([null, 0, 1]);
  });

  it('makes Resolve the main button after a done reply', async () => {
    await mount(sentThread());
    expect(byId('review-thread-resolve')!.getAttribute('data-variant'), 'a done reply').toBe('primary');
    await rendered!.unmount();
    await mount(threadRecord({ state: 'sent' }));
    expect(byId('review-thread-resolve')!.getAttribute('data-variant'), 'no reply').toBe('secondary');
  });
});

describe('Resolve while the composer holds text that is not stored', () => {
  const replied = (...drafts: ReturnType<typeof userMessage>[]) => threadRecord({ state: 'sent', messages: [sent, agentMessage(), ...drafts] });
  const openReply = async (body: string): Promise<void> => {
    await mount(replied());
    await click(byId('review-thread-reply')!);
    await setValue(box()!, body);
  };
  const actions = () => onAction.mock.calls.map(([action]) => ('body' in action ? [action.action, action.body] : [action.action]));

  it('stores a typed reply before it resolves the thread', async () => {
    await openReply('Typed just before Resolve');
    await click(byId('review-thread-resolve')!);
    await rendered!.unmount();
    rendered = undefined;
    expect(actions(), 'the reply is stored once, and the thread is resolved after it').toEqual([['reply', 'Typed just before Resolve'], ['resolve']]);
  });

  it('does not resolve when the reply is refused, shows the reason and keeps the text', async () => {
    await openReply('Keep this reply');
    results.push({ ok: false, message: 'The store is unavailable' });
    await click(byId('review-thread-resolve')!);
    await tick(0);
    expect(actions(), 'the store is the only call').toEqual([['reply', 'Keep this reply']]);
    expect(box()?.value, 'the text stays').toBe('Keep this reply');
    expect(byId('review-thread-composer')!.textContent, 'the reason shows under the text').toContain('The store is unavailable');
  });

  it('stores also what is typed during the store, and resolves after that', async () => {
    let release: (result: ActionResult) => void = () => undefined;
    await openReply('One');
    onAction.mockImplementationOnce(() => new Promise<ActionResult>((resolve) => void (release = resolve)));
    await click(byId('review-thread-resolve')!);
    await setValue(box()!, 'One two');
    expect(actions(), 'Resolve waits for the answer of the store').toEqual([['reply', 'One']]);
    await act(async () => release({ ok: true, thread: replied(userMessage({ id: 'tm_00000000000a', body: 'One' })) }));
    await tick(0);
    expect(actions(), 'the later text is stored before the thread is resolved').toEqual([['reply', 'One'], ['edit', 'One two'], ['resolve']]);
  });

  it('resolves after Cancel dropped a text that was refused', async () => {
    await mount(replied(userMessage({ id: 'tm_00000000000a', body: 'Thanks' })));
    await setValue(box()!, 'Thanks, but');
    results.push({ ok: false, message: 'The store is unavailable' });
    await tick(1_100);
    await click(byId('review-thread-cancel')!);
    await click(byId('review-thread-resolve')!);
    expect(actions(), 'the refusal of the dropped text does not hold the thread open').toEqual([['edit', 'Thanks, but'], ['resolve']]);
  });

  it('resolves without a store when the reply holds only blanks', async () => {
    await openReply('   ');
    await click(byId('review-thread-resolve')!);
    expect(actions(), 'blanks are not stored').toEqual([['resolve']]);
  });
});

describe('the buttons', () => {
  it('resolves, and reopens a resolved thread', async () => {
    await mount(threadRecord({ state: 'sent' }));
    await click(byId('review-thread-resolve')!);
    expect(onAction.mock.calls.at(-1)?.[0], 'resolve').toEqual({ action: 'resolve', threadId: 'th_000000000001' });
    await rendered!.unmount();
    await mount(threadRecord({ resolved: true, messages: [sent] }));
    expect([byId('review-thread-resolve'), byId('review-thread-reply'), byId('review-thread-delete'), box()], 'a resolved thread offers only Reopen').toEqual([null, null, null, null]);
    await click(byId('review-thread-reopen')!);
    expect(onAction.mock.calls.at(-1)?.[0], 'reopen').toEqual({ action: 'reopen', threadId: 'th_000000000001' });
  });

  it('shows no composer for a resolved thread, even when it still holds a draft message', async () => {
    await mount(threadRecord({ resolved: true }));
    expect(box(), 'a resolved thread is read, not written').toBeNull();
    expect(text('review-thread-message'), 'the draft still shows').toContain('Why not trim first?');
  });

  it('deletes a thread that was never sent, and only the draft message of one that was', async () => {
    await mount();
    await click(byId('review-thread-delete')!);
    expect(onAction.mock.calls.at(-1)?.[0], 'the whole thread').toEqual({ action: 'delete', threadId: 'th_000000000001' });
    await rendered!.unmount();
    await mount(threadRecord({ messages: [sent, userMessage({ id: 'tm_00000000000a', body: 'A follow-up' })] }));
    await click(byId('review-thread-delete')!);
    expect(onAction.mock.calls.at(-1)?.[0], 'the draft message').toEqual({ action: 'delete_message', threadId: 'th_000000000001', messageId: 'tm_00000000000a' });
    await rendered!.unmount();
    await mount(threadRecord({ state: 'sent' }));
    expect(byId('review-thread-delete'), 'a sent thread without a draft has nothing to delete').toBeNull();
  });

  it('shows the failure of a button', async () => {
    results.push({ ok: false, message: 'Only the latest changeset can be reopened' });
    await mount(threadRecord({ resolved: true, messages: [sent] }));
    await click(byId('review-thread-reopen')!);
    expect(text('review-thread-error'), 'the manager said no').toContain('Only the latest changeset can be reopened');
  });

  it('offers nothing to change when the changeset takes no decisions, but shows the thread', async () => {
    await mount(threadRecord(), { interactive: false });
    expect([byId('review-thread-resolve'), byId('review-thread-reply'), byId('review-thread-delete'), box()], 'no controls').toEqual([null, null, null, null]);
    expect(text('review-thread-message'), 'the message still shows').toContain('Why not trim first?');
  });
});

describe('the focus', () => {
  it('moves into the composer when the diff asks, and onto Reply when there is no composer', async () => {
    await mount(threadRecord(), { focusToken: 0 });
    expect(document.activeElement, 'nothing yet').not.toBe(box());
    await rendered!.rerender(createElement(ThreadZone, { thread: threadRecord(), interactive: true, agent: 'worker', onAction, focusToken: 1 }));
    expect(document.activeElement, 'the composer').toBe(box());
    await rendered!.unmount();
    await mount(threadRecord({ state: 'sent' }), { focusToken: 1 });
    await flush();
    expect((document.activeElement as HTMLElement | null)?.textContent, 'the first button of the thread').toBe('Reply');
  });
});
