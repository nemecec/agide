import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { openSurface } from '../openSurface';
import {
  ACCESS_CARD_TITLE,
  ALWAYS_HINT,
  alwaysLabel,
  callHint,
  cardScopes,
  expectedOf,
  isReadOnlyWrite,
  openLabel,
  OUTCOME_UNKNOWN_HINT,
  READ_ONLY_WRITE_HINT,
  REMOVAL_COPY_HINT,
  SESSION_ENDED_TEXT,
  SESSION_HINT,
  sizeText,
  TARGET_MOVED_TEXT,
} from '../../../core/access/accessCard';
import { ACCESS_ITEM_ORIGIN, ACCESS_MESSAGE_MAX_CHARS, type AccessDetail, type AccessRequestRecord, type AccessScope } from '../../../core/access/types';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import type { SessionInfo } from '../../../core/session/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { TextArea } from '../../ui/Field';
import { LineDiff } from '../../ui/LineDiff';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { plainText } from '../review/plainText';

interface Loaded {
  readonly record: AccessRequestRecord;
  readonly detail: AccessDetail;
}

const STYLE = {
  body: { display: 'flex', flexDirection: 'column', gap: 'var(--agide-space-2)', flexBasis: '100%' },
  title: { margin: 0, fontSize: 'var(--agide-type-body-size)', lineHeight: 'var(--agide-type-body-line)' },
  detail: { margin: 0, fontSize: 'var(--agide-type-small-size)', lineHeight: 'var(--agide-type-small-line)', overflowWrap: 'anywhere' },
  buttons: { display: 'flex', flexWrap: 'wrap', gap: 'var(--agide-space-2)', alignItems: 'center' },
  message: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--agide-space-1)',
    padding: 'var(--agide-space-2)',
    borderRadius: 'var(--agide-radius-md)',
    background: 'var(--agide-surface-inset)',
  },
  messageBody: {
    margin: 0,
    maxHeight: '16em',
    overflow: 'auto',
    fontFamily: 'var(--agide-font-mono)',
    fontSize: 'var(--agide-type-mono-size)',
    lineHeight: 'var(--agide-type-mono-line)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  list: { margin: 0, paddingLeft: 'var(--agide-space-4)', fontSize: 'var(--agide-type-small-size)', lineHeight: 'var(--agide-type-small-line)' },
} satisfies Record<string, CSSProperties>;

/**
 * The detail and the buttons of an access request card (0043 sections 4.9 and 4.10), for items of origin `access:request`.
 * The title line is app text; the target's title, the path, the proposed label, the removal list and the diff come from the
 * agent, a note, a file or a session, and the sender, subject and body of a message, show as plain text with control and bidirectional
 * characters escaped; the message is shown in an inset block under a label of the app, so no line of it reads as the app's own. A decision
 * carries back the revision, hash or digest of the detail that it rests on; when the target moved on, the card loads the new detail.
 */
export function AccessRequestActions({ item }: { readonly item: ItemRow }) {
  if (item.origin !== ACCESS_ITEM_ORIGIN) return null;
  return <AccessCard key={item.id} requestId={item.id} sessionId={item.sessionId} linkNodeId={item.linkNodeId} />;
}

function AccessCard({ requestId, sessionId, linkNodeId }: { readonly requestId: string; readonly sessionId: string | undefined; readonly linkNodeId: string | undefined }) {
  const [loaded, setLoaded] = useState<Loaded | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  const [sessionRuns, setSessionRuns] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const generation = useRef(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const deciding = useRef(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const current = ++generation.current;
    setRefreshing(true);
    const result = await api().invoke<Loaded>('access_request_get', { requestId });
    if (current !== generation.current) return;
    setRefreshing(false);
    setLoadFailed(!result.ok);
    if (result.ok) { setLoaded(result.value); setFailure(undefined); }
    else setFailure(result.error.message);
  }, [requestId]);

  const loadSession = useCallback(async (): Promise<boolean> => {
    if (sessionId === undefined) {
      setSessionRuns(false);
      return false;
    }
    const result = await api().invoke<SessionInfo>('session_get', { sessionId });
    const runs = result.ok && result.value !== undefined && result.value.status !== 'exited';
    setSessionRuns(runs);
    return runs;
  }, [sessionId]);

  useEffect(() => {
    void load();
    void loadSession();
    return api().subscribe((event) => {
      if (event.type === 'access.request_changed' && event.requestId === requestId) void load();
      else if ((event.type === 'session.status_changed' || event.type === 'session.exited') && event.session.id === sessionId) setSessionRuns(event.session.status !== 'exited');
      else if (event.type === 'session.closed' && event.sessionId === sessionId) setSessionRuns(false);
    });
  }, [load, loadSession, requestId, sessionId]);

  if (loaded === undefined) {
    return failure === undefined ? null : (
      <Notice tone="warning" data-testid="access-unreadable">
        This request cannot be shown: {failure}
      </Notice>
    );
  }
  const { record, detail } = loaded;
  if (record.state !== 'pending') return null;

  const decide = async (decision: AccessScope | 'deny'): Promise<void> => {
    if (deciding.current) return;
    deciding.current = true;
    setBusy(true);
    setFailure(undefined);
    const text = message.trim();
    const input = decision === 'deny' ? { requestId, decision, ...(text === '' ? {} : { message: text }) } : { requestId, decision, ...expectedOf(detail) };
    const result = await api().invoke('access_decide', input);
    setBusy(false);
    deciding.current = false;
    if (result.ok) return;
    if (result.error.code === 'refused') {
      void load();
      const runs = await loadSession();
      setFailure(decision === 'session' && !runs ? SESSION_ENDED_TEXT : TARGET_MOVED_TEXT);
      return;
    }
    setFailure(result.error.message);
  };

  const scopes = detail.preferences ? ['once'] as const : cardScopes(record, sessionRuns);
  const allowDisabled = busy || (!!detail.preferences && (refreshing || loadFailed || detail.preferences.refusal !== undefined || !detail.diff || detail.diff.revision === undefined || !detail.digest));
  const preferencesHint = !detail.preferences ? undefined
    : detail.preferences.refusal === 'session_ended' ? 'The assistant that proposed this has ended. Ask the current assistant to propose this change again.'
    : detail.preferences.refusal === 'conflict' ? 'These changes conflict. Decide the changes one by one in the note.'
    : !detail.diff ? 'The preview cannot be read. Try again.' : undefined;
  return (
    <div style={STYLE.body} data-testid="access-request" data-action={record.action}>
      <p style={STYLE.title} data-testid="access-title">
        {ACCESS_CARD_TITLE[record.action]}
      </p>
      <p style={STYLE.detail} data-testid="access-target">
        {plainText(detail.targetTitle)}
      </p>
      {detail.preferences && <>
        <p style={STYLE.detail}>Proposed by Assistant · {plainText(detail.preferences.sessionId)}</p>
        <Hint>Accepting makes these words standing instructions for the assistant. Check any words copied from a reader or page.</Hint>
      </>}
      {detail.path !== undefined && (
        <p style={STYLE.detail} data-testid="access-path">
          <code>{plainText(detail.path)}</code>
        </p>
      )}
      {detail.label !== undefined && (
        <p style={STYLE.detail} data-testid="access-label">
          {plainText(`PR ${detail.label.ref} · ${detail.label.relation}`)}
        </p>
      )}
      {detail.message !== undefined && (
        <>
          <p style={STYLE.detail} data-testid="access-message-label">
            Message
          </p>
          <div style={STYLE.message} role="group" aria-label="Message" data-testid="access-message">
            <p style={STYLE.detail} data-testid="access-message-from">
              From: {plainText(detail.message.fromTitle)}
            </p>
            <p style={STYLE.detail} data-testid="access-message-subject">
              Subject: {plainText(detail.message.subject)}
            </p>
            <p style={STYLE.messageBody} data-testid="access-message-body">
              {plainText(detail.message.body, { multiline: true })}
            </p>
          </div>
        </>
      )}
      {detail.items !== undefined && (
        <ul style={STYLE.list} data-testid="access-items">
          {detail.items.map((entry, index) => (
            <li key={index} data-testid="access-item">
              {plainText(entry.title)}
              {[entry.bytes === undefined ? undefined : sizeText(entry.bytes), entry.createdBy === undefined ? undefined : `created by ${entry.createdBy === 'agent' ? 'an agent' : 'you'}`, entry.changedAt === undefined ? undefined : `changed ${new Date(entry.changedAt).toLocaleString()}`]
                .filter((part) => part !== undefined)
                .map((part) => `, ${part}`)
                .join('')}
            </li>
          ))}
        </ul>
      )}
      {record.action === 'note.remove' && <Hint>{REMOVAL_COPY_HINT}</Hint>}
      {detail.diff !== undefined && <LineDiff before={detail.diff.before} after={detail.diff.after} testId="access-diff" />}
      {preferencesHint && <Hint data-testid="access-preferences-refusal">{preferencesHint}</Hint>}
      {record.performed && !busy && <Hint data-testid="access-outcome-unknown">{OUTCOME_UNKNOWN_HINT}</Hint>}
      {isReadOnlyWrite(record) && <Hint data-testid="access-read-only">{READ_ONLY_WRITE_HINT}</Hint>}
      {detail.preferences?.refusal !== 'session_ended' && <Hint data-testid="access-call">{callHint(record)}</Hint>}
      {failure !== undefined && (
        <Notice tone="warning" data-testid="access-failure">
          {failure}
        </Notice>
      )}
      <div style={STYLE.buttons}>
        {scopes.includes('once') && (
          <Button variant="primary" disabled={allowDisabled} onClick={() => void decide('once')} data-testid="access-allow-once">
            Allow once
          </Button>
        )}
        {scopes.includes('session') && (
          <Button disabled={allowDisabled} onClick={() => void decide('session')} data-testid="access-allow-session" title={SESSION_HINT[record.action]}>
            Allow for this session
          </Button>
        )}
        {scopes.includes('always') && (
          <Button disabled={allowDisabled} onClick={() => void decide('always')} data-testid="access-allow-always" title={ALWAYS_HINT[record.action]}>
            {alwaysLabel(record)}
          </Button>
        )}
        <Button variant="danger-quiet" disabled={busy} onClick={() => void decide('deny')} data-testid="access-deny">
          Deny
        </Button>
        {linkNodeId !== undefined && (
          <Button variant="quiet" onClick={() => void openSurface(linkNodeId)} data-testid="access-open">
            {openLabel(record)}
          </Button>
        )}
      </div>
      {scopes.includes('session') && SESSION_HINT[record.action] !== '' && <Hint data-testid="access-session-hint">{SESSION_HINT[record.action]}</Hint>}
      {scopes.includes('always') && ALWAYS_HINT[record.action] !== '' && <Hint data-testid="access-always-hint">{ALWAYS_HINT[record.action]}</Hint>}
      <Disclosure label="Message with a denial" data-testid="access-deny-disclosure">
        <TextArea label="The agent reads it with the denial" value={message} maxLength={ACCESS_MESSAGE_MAX_CHARS} onChange={(event) => setMessage(event.target.value)} data-testid="access-deny-message" />
      </Disclosure>
    </div>
  );
}
