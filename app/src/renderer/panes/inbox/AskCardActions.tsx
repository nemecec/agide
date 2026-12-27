import { useEffect, useState, type CSSProperties } from 'react';
import { ASK_ANSWER_TEXT_MAX, ASK_ITEM_ORIGIN, type AskDelivery, type AskRecord } from '../../../core/inbox/askTypes';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { emptyAnswer, updateAnswer, useAnswer } from './answerDrafts';
export { hasAnswerDraft } from './answerDrafts';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { plainText } from '../review/plainText';

export interface AskPayload {
  readonly options: readonly { readonly id: string; readonly label: string }[];
  readonly allowFreeText: boolean;
  /** How far the answer got, as the ask service last copied it into the item; absent while the question has no answer. */
  readonly delivery?: SentDelivery;
  /** The asking session was closed: it never runs again. */
  readonly sessionClosed?: true;
}

type SentDelivery = Exclude<AskDelivery, 'none'>;

const OPTION_ID = /^[a-z0-9_-]{1,32}$/;

/** The order in which an answer moves on: a later step never gives way to an earlier one that arrives late. */
const STEP: Record<SentDelivery, number> = { queued: 1, notice: 2, stdin: 2, context: 2, failed: 2, in_call: 3, read: 3 };

/** The deliveries after which the agent has the answer. */
const REACHED: ReadonlySet<AskDelivery> = new Set(['context', 'in_call', 'read']);

const isSent = (value: unknown): value is SentDelivery => typeof value === 'string' && Object.hasOwn(STEP, value);

const later = (current: SentDelivery | undefined, next: SentDelivery | undefined): SentDelivery | undefined =>
  next !== undefined && (current === undefined || STEP[next] > STEP[current]) ? next : current;

/** The options, the free-text switch and the delivery from the item's payload, or `undefined` when the payload is not an ask's. */
export function readAskPayload(payload: unknown): AskPayload | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { options, allowFreeText, delivery, sessionClosed } = payload as { options?: unknown; allowFreeText?: unknown; delivery?: unknown; sessionClosed?: unknown };
  if (!Array.isArray(options) || typeof allowFreeText !== 'boolean') return undefined;
  const parsed = options.flatMap((option: unknown) => {
    const { id, label } = (option ?? {}) as { id?: unknown; label?: unknown };
    return typeof id === 'string' && OPTION_ID.test(id) && typeof label === 'string' ? [{ id, label }] : [];
  });
  if (parsed.length !== options.length) return undefined;
  return { options: parsed, allowFreeText, ...(isSent(delivery) ? { delivery } : {}), ...(sessionClosed === true ? { sessionClosed } : {}) };
}

/** What the card of a reopened, unanswered question of a closed session says in place of the answer controls. */
export const SESSION_CLOSED_TEXT = 'The session was closed; no agent can read an answer';

/** What the card says about an answer that was sent. An answer of a closed session that did not reach the agent never will. */
export function deliveryText(delivery: AskDelivery, sessionClosed = false): string {
  if (sessionClosed && !REACHED.has(delivery)) return 'The session was closed; no agent will read this answer';
  switch (delivery) {
    case 'in_call':
    case 'read':
      return 'Read by the agent';
    case 'context':
      return 'Given to the agent with the next prompt of its session';
    case 'failed':
      return 'The session could not be told; the agent can still read the answer with inbox_ask_result';
    default:
      return 'Waiting for the session to read it';
  }
}

const COLUMN: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 'var(--agide-space-2)', flexBasis: '100%' };
const ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 'var(--agide-space-2)' };

/**
 * The answer controls of a question an agent asked with `inbox_ask` (0043 sections 4.4 and 4.9): one button per option,
 * a field for free text when the question allows it, Send, and Withdraw question. An option only picks the id that
 * goes back to the asking session; nothing else runs. The labels are agent text: text nodes, with control and
 * bidirectional characters shown as escapes. A question with an answer, open or done, shows how far the answer got
 * (from the item's payload, then from the `inbox.ask_changed` events) and no controls.
 */
export function AskCardActions({ item }: { readonly item: ItemRow }) {
  if (item.origin !== ASK_ITEM_ORIGIN) return null;
  const payload = readAskPayload(item.payload);
  if (payload === undefined) {
    return (
      <Notice tone="warning" data-testid="ask-unreadable">
        This question cannot be answered here: its record is incomplete.
      </Notice>
    );
  }
  return <AskBody key={item.id} itemId={item.id} title={item.message} open={item.state !== 'done'} payload={payload} />;
}

const watched = new WeakSet<object>();
function watchAnswers(): void {
  const bridge = api();
  if (watched.has(bridge)) return;
  watched.add(bridge);
  bridge.subscribe(event => {
    if (api() === bridge && event.type === 'inbox.item_changed' && event.item.state === 'done') updateAnswer(event.item.id, emptyAnswer);
  });
}

function AskBody({ itemId, title, open, payload }: { readonly itemId: string; readonly title: string; readonly open: boolean; readonly payload: AskPayload }) {
  watchAnswers();
  const [{ choice, text }, update] = useAnswer(itemId, `Answer: ${title}`);
  const setChoice = (choice: string | undefined): void => update({ choice });
  const setText = (text: string): void => update({ text });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [delivery, setDelivery] = useState<SentDelivery | undefined>(payload.delivery);
  const move = (next: AskDelivery): void => setDelivery((current) => later(current, isSent(next) ? next : undefined));

  useEffect(() => move(payload.delivery ?? 'none'), [payload.delivery]);
  useEffect(() => { if (!open || delivery !== undefined) update(emptyAnswer); }, [open, delivery]);
  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type === 'inbox.ask_changed' && event.askId === itemId) move(event.delivery);
      }),
    [itemId],
  );

  const trimmed = text.trim();
  const canSend = !busy && (choice !== undefined || (payload.allowFreeText && trimmed !== ''));
  const send = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const result = await api().invoke<AskRecord>('inbox_answer', { itemId, ...(choice === undefined ? {} : { choice }), ...(payload.allowFreeText && trimmed !== '' ? { text } : {}) });
    setBusy(false);
    if (result.ok) { update(emptyAnswer); move(result.value.delivery); }
    else setError(result.error.message);
  };
  const withdraw = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const result = await api().invoke('inbox_resolve', { itemId, resolution: 'dismissed' });
    setBusy(false);
    if (!result.ok) setError(result.error.message);
    else update(emptyAnswer);
  };

  if (delivery !== undefined) {
    return (
      <Hint data-testid="ask-delivery" data-delivery={delivery}>
        {deliveryText(delivery, payload.sessionClosed)}
      </Hint>
    );
  }
  if (!open) return null;
  const withdrawButton = (
    <Button variant="quiet" disabled={busy} onClick={() => void withdraw()} data-testid="ask-withdraw">
      Withdraw question
    </Button>
  );
  const errorNotice = error !== undefined && (
    <Notice tone="danger" data-testid="ask-error">
      {error}
    </Notice>
  );
  if (payload.sessionClosed === true) {
    return (
      <div style={COLUMN} data-testid="ask-closed">
        <Hint data-testid="ask-session-closed">{SESSION_CLOSED_TEXT}</Hint>
        {errorNotice}
        <div style={ROW}>{withdrawButton}</div>
      </div>
    );
  }
  return (
    <div style={COLUMN} data-testid="ask-actions">
      {payload.options.length > 0 && (
        <div style={ROW} role="group" aria-label="Answers">
          {payload.options.map((option) => (
            <Button key={option.id} aria-pressed={choice === option.id} variant={choice === option.id ? 'primary' : 'secondary'} disabled={busy} onClick={() => setChoice(choice === option.id ? undefined : option.id)} data-testid={`ask-option-${option.id}`}>
              {plainText(option.label)}
            </Button>
          ))}
        </div>
      )}
      {payload.allowFreeText && <TextArea label="Your answer" maxLength={ASK_ANSWER_TEXT_MAX} value={text} disabled={busy} onChange={(event) => setText(event.target.value)} data-testid="ask-text" />}
      {errorNotice}
      <div style={ROW}>
        <Button variant="primary" disabled={!canSend} loading={busy} onClick={() => void send()} data-testid="ask-send">
          Send
        </Button>
        {withdrawButton}
      </div>
    </div>
  );
}
