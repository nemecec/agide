import { useEffect, useRef, useState } from 'react';
import type { ReviewCommandInput } from '../../../core/review/commands';
import type { ThreadMessage, ThreadRecord } from '../../../core/review/schemas';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { Disclosure } from '../../ui/Disclosure';
import { ACTION_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import type { StoreTyped } from './openComposers';
import { plainText } from './plainText';
import { placeInWork, threadPlace } from './reviewModel';
import { ThreadComposer } from './ThreadComposer';
import { ANCHOR_CHIPS, MESSAGE_STATE_WORDS, MOVED_NOTICE, OUTDATED_NOTICE, REPLY_CHIPS, THREAD_STATE_CHIPS, isAnchorSnapshot, lastAgentReply, lastDraft, neverSent, snapshotRows, symbolText } from './threadModel';

/** One call of `review_thread` other than `create`; the zone fills in `threadId`. */
export type ThreadAction = Exclude<ReviewCommandInput<'review_thread'>, { action: 'create' }>;

/** What the pane answers to an action: the thread as the manager returned it, nothing for a delete, or the message of a failure. */
export type ActionResult = { readonly ok: true; readonly thread: ThreadRecord | undefined } | { readonly ok: false; readonly message: string };

export interface ThreadZoneProps {
  readonly thread: ThreadRecord;
  readonly interactive: boolean;
  /** The agent's name for the author line of its replies. */
  readonly agent: string;
  /** Names the place of the thread in its heading, for lists that are not under the lines themselves. */
  readonly showPlace?: boolean;
  onAction(action: ThreadAction): Promise<ActionResult>;
  /** Escape in the composer: the focus goes back to the diff. */
  onLeave?(): void;
  /** A number that changes when the diff asks this thread to take the focus (Enter on its line). */
  readonly focusToken?: number;
}

function Snapshot({ thread }: { readonly thread: ThreadRecord }) {
  const { snapshot, previousSnapshot } = thread;
  if (!isAnchorSnapshot(snapshot)) {
    return (
      <Disclosure label="What the agent will see" data-testid="review-thread-context">
        <p className="review-muted">{thread.anchor.level === 'line' ? 'No code context is stored for this comment yet.' : 'This comment names no lines, so no code goes with it.'}</p>
      </Disclosure>
    );
  }
  const rows = (lines: typeof snapshot) =>
    snapshotRows(lines).map((row) => (
      <div key={row.key} className="review-snapshot-row" data-selected={row.selected || undefined}>
        {row.text}
      </div>
    ));
  return (
    <Disclosure label="What the agent will see" data-testid="review-thread-context">
      <p className="review-muted">
        {snapshot.symbol === undefined ? 'The code around the lines, as data.' : `In ${symbolText(snapshot.symbol)}.`}
        {snapshot.elided > 0 ? ` ${String(snapshot.elided)} selected lines in the middle are left out.` : ''}
      </p>
      <pre className="review-snapshot" tabIndex={0} aria-label="Code the agent will see">
        {snapshot.hunkHeader === null ? null : <div className="review-snapshot-row">{plainText(snapshot.hunkHeader)}</div>}
        {rows(snapshot)}
      </pre>
      {previousSnapshot === undefined ? null : (
        <>
          <p className="review-muted">It was here before the code moved:</p>
          <pre className="review-snapshot" tabIndex={0} aria-label="Code where the comment was before it moved">
            {rows(previousSnapshot)}
          </pre>
        </>
      )}
    </Disclosure>
  );
}

function Message({ message, agent }: { readonly message: ThreadMessage; readonly agent: string }) {
  const own = message.author === 'user';
  return (
    <li className="review-message" data-author={message.author} data-state={message.state} data-testid="review-thread-message">
      <div className="review-message-head">
        <strong>{own ? 'You' : `${plainText(agent)} replied`}</strong>
        {own ? <Chip label={MESSAGE_STATE_WORDS[message.state === 'sent' ? 'sent' : 'draft']} /> : <Chip tone={REPLY_CHIPS[message.replyState ?? 'question'].tone} label={REPLY_CHIPS[message.replyState ?? 'question'].label} data-testid="review-thread-reply-state" />}
        {own ? null : <span className="review-muted">Text written by the agent</span>}
      </div>
      <p className="review-message-body">{plainText(message.body, { multiline: true })}</p>
    </li>
  );
}

/**
 * A thread under the last line of its range, above the first line of its file, or in the summary (0047 section 5.8): the messages in
 * order with their author lines, the reply chip, the anchor state, the composer for the draft message or a reply, and the buttons
 * Resolve, Reopen, Delete and Reply. A draft is stored a second after the last keystroke and by Save draft or Cmd+Enter. Agent text
 * is plain text with escapes.
 */
export function ThreadZone({ thread, interactive, agent, showPlace = false, onAction, onLeave, focusToken = 0 }: ThreadZoneProps) {
  const [override, setOverride] = useState<ThreadRecord | undefined>();
  const [replying, setReplying] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();
  const shown = override ?? thread;
  const latest = useRef(shown);
  latest.current = shown;
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  /** What Delete took last: the text that a composer holds as it goes away with the deleted draft is not stored again. */
  const deleted = useRef<'thread' | 'message' | undefined>(undefined);
  const storeTyped = useRef<StoreTyped | undefined>(undefined);
  const root = useRef<HTMLElement>(null);

  useEffect(() => setOverride(undefined), [thread]);
  useEffect(() => {
    if (focusToken > 0) root.current?.querySelector<HTMLElement>('textarea, [data-testid="review-thread-reply"], [data-testid="review-thread-resolve"], [data-testid="review-thread-reopen"]')?.focus();
  }, [focusToken]);

  const perform = (build: (current: ThreadRecord) => ThreadAction | undefined): Promise<ActionResult | undefined> => {
    const next = chain.current.then(async (): Promise<ActionResult | undefined> => {
      const action = build(latest.current);
      if (action === undefined) return undefined;
      const result = await onAction(action);
      if (result.ok) {
        deleted.current = action.action === 'delete' ? 'thread' : action.action === 'delete_message' ? 'message' : undefined;
        setFailure(undefined);
        if (result.thread !== undefined) {
          latest.current = result.thread;
          setOverride(result.thread);
        }
      } else setFailure(result.message);
      return result;
    });
    chain.current = next.catch(() => undefined);
    return next;
  };

  const draft = lastDraft(shown);
  const reply = lastAgentReply(shown);
  const resolved = shown.state === 'resolved';
  const outdated = shown.anchorState === 'outdated';
  const composing = interactive && !resolved && (draft !== undefined || replying);
  const state = THREAD_STATE_CHIPS[shown.state];

  const writeDraft = async (text: string): Promise<string | undefined> => {
    const result = await perform((current) => {
      const existing = lastDraft(current);
      if (deleted.current === 'thread' || (deleted.current === 'message' && existing === undefined)) return undefined;
      return existing === undefined ? { action: 'reply', threadId: current.id, body: text } : { action: 'edit', threadId: current.id, messageId: existing.id, body: text };
    });
    return result?.ok === false ? result.message : undefined;
  };
  const startReply = (): void => {
    deleted.current = undefined;
    setReplying(true);
  };
  const remove = (): void => {
    void perform((current) => {
      if (neverSent(current)) return { action: 'delete', threadId: current.id };
      const existing = lastDraft(current);
      return existing === undefined ? undefined : { action: 'delete_message', threadId: current.id, messageId: existing.id };
    }).then(() => setReplying(false));
  };
  /** The thread takes no text once it is resolved, so what the composer holds is stored first; a refusal shows under the text. */
  const resolve = async (): Promise<void> => {
    if ((await storeTyped.current?.()) === undefined) await perform((current) => ({ action: 'resolve', threadId: current.id }));
  };
  const canDelete = interactive && !resolved && (neverSent(shown) || draft !== undefined);

  return (
    <article ref={root} className="review-thread" data-testid="review-thread" data-thread={shown.id} data-state={shown.state} data-anchor={shown.anchorState} aria-label={`Comment thread, ${state.label.toLowerCase()}`}>
      <header className="review-thread-head">
        {showPlace ? <code className="review-thread-place">{threadPlace(shown)}</code> : null}
        <Chip tone={state.tone} label={state.label} data-testid="review-thread-state" />
        {shown.anchorState === 'current' ? null : <Chip tone={ANCHOR_CHIPS[shown.anchorState].tone} label={ANCHOR_CHIPS[shown.anchorState].label} data-testid="review-thread-anchor" />}
      </header>
      {outdated ? (
        <Notice tone="warning" role="status" data-testid="review-thread-outdated">
          {OUTDATED_NOTICE}
        </Notice>
      ) : null}
      {shown.anchorState === 'moved' ? <p className="review-muted">{MOVED_NOTICE}</p> : null}
      <ol className="review-messages">
        {shown.messages.map((message) => (
          <Message key={message.id} message={message} agent={agent} />
        ))}
      </ol>
      <Snapshot thread={shown} />
      {composing ? (
        <ThreadComposer
          label={draft === undefined ? 'Your reply' : 'Your message'}
          place={placeInWork(threadPlace(shown), agent)}
          initialText={draft?.body ?? ''}
          autoFocus={draft === undefined}
          error={failure}
          storeTyped={storeTyped}
          onStore={writeDraft}
          onCancel={() => {
            setReplying(false);
            onLeave?.();
          }}
          onLeave={() => onLeave?.()}
          onDone={() => setReplying(false)}
        />
      ) : failure !== undefined ? (
        <Notice tone="danger" data-testid="review-thread-error">
          {failure}
        </Notice>
      ) : null}
      {interactive ? (
        <div className="review-thread-actions">
          {resolved ? (
            <Button size="sm" data-testid="review-thread-reopen" onClick={() => void perform((current) => ({ action: 'reopen', threadId: current.id }))}>
              Reopen
            </Button>
          ) : (
            <>
              {!composing ? (
                <Button size="sm" icon={ACTION_ICONS.comment.icon} data-testid="review-thread-reply" onClick={startReply}>
                  Reply
                </Button>
              ) : null}
              <Button size="sm" variant={reply?.replyState === 'done' ? 'primary' : 'secondary'} data-testid="review-thread-resolve" onClick={() => void resolve()}>
                Resolve
              </Button>
              {outdated && shown.anchor.level === 'line' ? (
                <Button size="sm" data-testid="review-thread-to-file" onClick={() => void perform((current) => ({ action: 'to_file', threadId: current.id }))}>
                  Keep as file comment
                </Button>
              ) : null}
            </>
          )}
          {canDelete ? (
            <Button size="sm" variant="danger-quiet" data-testid="review-thread-delete" onClick={remove}>
              Delete
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
