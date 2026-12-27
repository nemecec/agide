// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASK_ITEM_ORIGIN } from '../../../core/inbox/askTypes';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { AskCardActions, deliveryText, readAskPayload, SESSION_CLOSED_TEXT } from './AskCardActions';
import { unsavedTexts } from '../unsavedText';
import { ItemCard } from './ItemCard';
import { useInbox } from './useInbox';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const item = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'ask1',
  folderId: 'f1',
  folderRemoved: false,
  kind: 'input',
  state: 'new',
  urgency: 'high',
  source: 'agent',
  origin: ASK_ITEM_ORIGIN,
  sessionId: 's1',
  message: 'Ship it?',
  textAuthor: 'agent',
  payload: { options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], allowFreeText: true },
  occurrences: 1,
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  ...patch,
});

const record = (delivery: string) => ({ askId: 'ask1', sessionId: 's1', options: [], allowFreeText: true, wait: true, timeoutAt: '', callState: 'returned', delivery });

async function mount(row: ItemRow, responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi({ inbox_answer: record('in_call'), inbox_resolve: {}, ...responders });
  rendered = await render(createElement(AskCardActions, { item: row }));
}

describe('AskCardActions', () => {
  it('renders nothing for an item that is not a question', async () => {
    await mount(item({ origin: 'mcp:inbox_post' }));
    expect(byId('ask-actions'), 'no controls').toBeNull();
  });

  it('sends the chosen option id, and only the id', async () => {
    await mount(item({ payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false } }));
    expect(byId('ask-text'), 'no free text field when the question takes none').toBeNull();
    expect((byId('ask-send') as HTMLButtonElement).disabled, 'nothing to send before a choice').toBe(true);
    await click(byId('ask-option-yes')!);
    expect(byId('ask-option-yes')?.getAttribute('aria-pressed'), 'the option shows as chosen').toBe('true');
    await click(byId('ask-send')!);
    expect(fake.invoke, 'the answer carries the item and the option id').toHaveBeenCalledWith('inbox_answer', { itemId: 'ask1', choice: 'yes' });
    expect(fake.invoke.mock.calls.map((call) => call[0]), 'no other command runs for an option').toEqual(['inbox_answer']);
  });

  it('sends free text with a choice and shows how far the answer got', async () => {
    await mount(item(), { inbox_answer: record('queued') });
    await click(byId('ask-option-no')!);
    await setValue(byId('ask-text') as HTMLTextAreaElement, 'not before Friday');
    await click(byId('ask-send')!);
    expect(fake.invoke, 'choice and text go together').toHaveBeenCalledWith('inbox_answer', { itemId: 'ask1', choice: 'no', text: 'not before Friday' });
    expect(byId('ask-delivery')?.textContent, 'a queued answer waits for the session').toBe('Waiting for the session to read it');
    await act(async () => fake.emit({ type: 'inbox.ask_changed', askId: 'other', callState: 'returned', delivery: 'read' }));
    expect(byId('ask-delivery')?.dataset['delivery'], 'an event of another question changes nothing').toBe('queued');
    await act(async () => fake.emit({ type: 'inbox.ask_changed', askId: 'ask1', callState: 'returned', delivery: 'read' }));
    expect(byId('ask-delivery')?.textContent, 'the read shows when the agent reads it').toBe('Read by the agent');
  });

  it('sends free text alone for a question without options, and not blank text', async () => {
    await mount(item({ payload: { options: [], allowFreeText: true } }));
    await setValue(byId('ask-text') as HTMLTextAreaElement, '   ');
    expect((byId('ask-send') as HTMLButtonElement).disabled, 'blank text is no answer').toBe(true);
    await setValue(byId('ask-text') as HTMLTextAreaElement, 'blue');
    await click(byId('ask-send')!);
    expect(fake.invoke, 'the text is sent').toHaveBeenCalledWith('inbox_answer', { itemId: 'ask1', text: 'blue' });
  });

  it('withdraws the question by dismissing its item', async () => {
    await mount(item());
    await click(byId('ask-withdraw')!);
    expect(fake.invoke, 'the item is dismissed, which ends the question').toHaveBeenCalledWith('inbox_resolve', { itemId: 'ask1', resolution: 'dismissed' });
  });

  it('shows a refused answer as text on the card', async () => {
    await mount(item(), { inbox_answer: { ok: false, error: { code: 'failed', message: 'the question is already answered or withdrawn' } } });
    await click(byId('ask-option-yes')!);
    await click(byId('ask-send')!);
    expect(byId('ask-error')?.textContent, 'the refusal shows').toContain('already answered or withdrawn');
    expect(byId('ask-actions'), 'the controls stay').not.toBeNull();
  });

  it('shows option labels as text: markup stays literal and hidden characters show as escapes', async () => {
    await mount(item({ payload: { options: [{ id: 'a', label: '<img src=x onerror=alert(1)>' }, { id: 'b', label: 'abc‮def\u001b[31m' }], allowFreeText: false } }));
    expect(byId('ask-option-a')?.textContent, 'markup is text').toBe('<img src=x onerror=alert(1)>');
    expect(byId('ask-option-a')?.querySelector('img'), 'no element is made from a label').toBeNull();
    expect(byId('ask-option-b')?.textContent, 'the bidi override and the escape show as escapes').toBe('abc\\u{202E}def\\u{001B}[31m');
  });

  it('offers no answer controls for a done question and warns about an unreadable record', async () => {
    await mount(item({ state: 'done', resolution: 'dismissed' }));
    expect(byId('ask-actions'), 'a done question takes no answer').toBeNull();
    await rendered?.unmount();
    await mount(item({ payload: { options: [{ id: 'Bad Id', label: 'x' }], allowFreeText: false } }));
    expect(byId('ask-unreadable'), 'a payload with a bad option id is not offered').not.toBeNull();
  });

  it('shows the delivery of a done, answered question on its inbox card and follows the ask events', async () => {
    fake = installFakeApi({ inbox_context: {} });
    const answered = item({ state: 'done', resolution: 'answered', payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false, delivery: 'notice' } });
    rendered = await render(createElement(ItemCard, { item: answered, canPeek: false, peeking: false, onPeek: () => undefined }));
    expect(byId('ask-delivery')?.textContent, 'the card opened after the answer shows the stored delivery').toBe('Waiting for the session to read it');
    expect(byId('ask-actions'), 'a done question offers no answer').toBeNull();
    await act(async () => fake.emit({ type: 'inbox.ask_changed', askId: 'ask1', callState: 'returned', delivery: 'read' }));
    expect(byId('ask-delivery')?.textContent, 'the hint follows the read').toBe('Read by the agent');
    const readEarlier = { ...answered, updatedAt: '2026-12-04T10:01:00.000Z', payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false, delivery: 'context' } };
    await rendered.rerender(createElement(ItemCard, { item: readEarlier, canPeek: false, peeking: false, onPeek: () => undefined }));
    expect(byId('ask-delivery')?.textContent, 'an item read before the event does not take the hint back').toBe('Read by the agent');
  });

  it('takes a later delivery from a refreshed item', async () => {
    const queued = item({ state: 'done', resolution: 'answered', payload: { options: [], allowFreeText: true, delivery: 'queued' } });
    await mount(queued);
    expect(byId('ask-delivery')?.dataset['delivery'], 'the stored delivery').toBe('queued');
    await rendered?.rerender(createElement(AskCardActions, { item: { ...queued, payload: { options: [], allowFreeText: true, delivery: 'context' } } }));
    expect(byId('ask-delivery')?.dataset['delivery'], 'the delivery of the refreshed item').toBe('context');
  });

  it('shows the current delivery when the card opens again after a delivery change that no inbox event reported', async () => {
    vi.useFakeTimers();
    try {
      let stored = 'notice';
      const row = () => item({ state: 'done', resolution: 'answered', payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false, delivery: stored } });
      fake = installFakeApi({ inbox_context: {}, inbox_list: () => ({ items: [row()], unread: 0 }) });
      const Pane = ({ open }: { open: boolean }) => {
        const shown = useInbox({}).items[0];
        return open && shown !== undefined ? createElement(ItemCard, { item: shown, canPeek: false, peeking: false, onPeek: () => undefined }) : null;
      };
      rendered = await render(createElement(Pane, { open: true }));
      expect(byId('ask-delivery')?.textContent, 'the card of the typed notice').toBe('Waiting for the session to read it');
      await rendered.rerender(createElement(Pane, { open: false }));
      stored = 'read';
      await act(async () => {
        fake.emit({ type: 'inbox.ask_changed', askId: 'ask1', callState: 'returned', delivery: 'read' });
        await vi.advanceTimersByTimeAsync(50);
      });
      await rendered.rerender(createElement(Pane, { open: true }));
      expect(byId('ask-delivery')?.textContent, 'the card opened again shows the read that happened while it was closed').toBe('Read by the agent');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that no agent will read an answer of a closed session that its session did not take', async () => {
    const closed = (delivery: string) => item({ state: 'done', resolution: 'answered', payload: { options: [], allowFreeText: true, delivery, sessionClosed: true } });
    await mount(closed('failed'));
    expect(byId('ask-delivery')?.textContent, 'a failed answer of a closed session').toBe('The session was closed; no agent will read this answer');
    await rendered?.rerender(createElement(AskCardActions, { item: item({ state: 'done', resolution: 'answered', payload: { options: [], allowFreeText: true, delivery: 'failed' } }) }));
    expect(byId('ask-delivery')?.textContent, 'a failed answer of a session that still exists').toContain('can still read the answer');
    await rendered?.unmount();
    await mount(closed('notice'));
    expect(byId('ask-delivery')?.textContent, 'a typed notice that the agent never followed').toBe('The session was closed; no agent will read this answer');
  });

  it('offers no answer controls for a reopened question that has an answer', async () => {
    await mount(item({ state: 'seen', payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: true, delivery: 'read' } }));
    expect(byId('ask-actions'), 'the answer was given once').toBeNull();
    expect(byId('ask-delivery')?.textContent, 'the card says where the answer is').toBe('Read by the agent');
  });

  it('offers no answer for a reopened, unanswered question of a closed session, only its withdrawal', async () => {
    await mount(item({ state: 'seen', payload: { options: [{ id: 'yes', label: 'Yes' }], allowFreeText: true, sessionClosed: true } }));
    expect(byId('ask-send'), 'no Send control: no agent can read an answer').toBeNull();
    expect(byId('ask-option-yes'), 'no option buttons').toBeNull();
    expect(byId('ask-text'), 'no answer field').toBeNull();
    expect(byId('ask-session-closed')?.textContent, 'the card says why').toBe(SESSION_CLOSED_TEXT);
    await click(byId('ask-withdraw')!);
    expect(fake.invoke.mock.calls.some(([id, input]) => id === 'inbox_resolve' && (input as { resolution: string }).resolution === 'dismissed'), 'the question can still be withdrawn').toBe(true);
  });

  it('reads only well-formed payloads and names each delivery', () => {
    expect(readAskPayload({ options: [], allowFreeText: true, delivery: 'context' })?.delivery, 'the stored delivery').toBe('context');
    expect(readAskPayload({ options: [], allowFreeText: true, delivery: 'typed' })?.delivery, 'an unknown delivery is none').toBeUndefined();
    expect(readAskPayload({ options: [{ id: 'a', label: 'A' }], allowFreeText: false }), 'a good payload').toEqual({ options: [{ id: 'a', label: 'A' }], allowFreeText: false });
    expect(readAskPayload({ options: 'a', allowFreeText: false }), 'options not a list').toBeUndefined();
    expect(readAskPayload({ options: [], allowFreeText: 'yes' }), 'switch not a boolean').toBeUndefined();
    expect(readAskPayload(null), 'no payload').toBeUndefined();
    expect(readAskPayload({ options: [{ id: 'a', label: 3 }], allowFreeText: true }), 'a label that is no text').toBeUndefined();
    expect(['none', 'queued', 'notice', 'stdin'].map((delivery) => deliveryText(delivery as never)), 'not read yet').toEqual(Array(4).fill('Waiting for the session to read it'));
    expect(deliveryText('in_call'), 'the call got it').toBe('Read by the agent');
    expect(deliveryText('context'), 'context').toContain('next prompt');
    expect(deliveryText('failed'), 'failed').toContain('could not be told');
    expect(readAskPayload({ options: [], allowFreeText: true, delivery: 'failed', sessionClosed: true })?.sessionClosed, 'the mark of a closed session').toBe(true);
    expect(readAskPayload({ options: [], allowFreeText: true, delivery: 'failed', sessionClosed: 'yes' })?.sessionClosed, 'a mark that is not true is none').toBeUndefined();
    const closedTexts = (['queued', 'notice', 'stdin', 'failed', 'context', 'in_call', 'read'] as const).map((delivery) => deliveryText(delivery, true));
    expect(closedTexts, 'after the close only an answer that reached the agent keeps its text').toEqual([
      ...Array(4).fill('The session was closed; no agent will read this answer'),
      deliveryText('context'),
      'Read by the agent',
      'Read by the agent',
    ]);
  });
});

it('keeps the answer and choice when its card is mounted again', async () => {
  await mount(item());
  await click(byId('ask-option-yes')!);
  await setValue(byId('ask-text') as HTMLTextAreaElement, 'typed answer');
  await rendered!.unmount();
  rendered = await render(createElement(AskCardActions, { item: item() }));
  expect((byId('ask-text') as HTMLTextAreaElement).value, 'the answer survives leaving its card').toBe('typed answer');
  expect(byId('ask-option-yes')?.getAttribute('aria-pressed'), 'the selected option survives').toBe('true');
});

it('names an answer with its question in the leave query', async () => {
  await mount(item());
  await setValue(byId('ask-text') as HTMLTextAreaElement, 'yes');
  expect(unsavedTexts(), 'the answer names its question').toEqual(['Answer: Ship it?']);
});

it('clears an unmounted answer when its question ends', async () => {
  await mount(item());
  await setValue(byId('ask-text') as HTMLTextAreaElement, 'draft');
  await rendered!.unmount(); rendered = undefined;
  await act(async () => fake.emit({ type: 'inbox.item_changed', item: { id: 'ask1', state: 'done' } } as never));
  expect(unsavedTexts()).not.toContain('Answer: Ship it?');
});
