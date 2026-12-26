import { useEffect, useState, type CSSProperties } from 'react';
import { cardRevisionOf, heldClassId, HOOK_APPROVAL_ORIGIN, isHeld, waitLeftText } from '../../../core/hooks/approvals/heldItem';
import { HOOK_DENY_MESSAGE_MAX, type HookApprovalState } from '../../../core/hooks/types';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { TextArea } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';

const TICK_MS = 30_000;

const STYLE = {
  body: { display: 'flex', flexDirection: 'column', gap: 'var(--agide-space-2)', flexBasis: '100%' },
  buttons: { display: 'flex', flexWrap: 'wrap', gap: 'var(--agide-space-2)', alignItems: 'center' },
} satisfies Record<string, CSSProperties>;

/**
 * "Allow once" and "Deny" for a permission request a PTY session holds open (0043 section 4.2), for the approval
 * items of `hook:PermissionRequest` that the broker holds. The buttons go away when the request ends in another way:
 * an answer in the terminal, the CLI closing it, or the end of the wait.
 */
export function HookApprovalActions({ item }: { readonly item: ItemRow }) {
  if (item.origin !== HOOK_APPROVAL_ORIGIN || item.state === 'done' || !isHeld(item.payload)) return null;
  return <HeldCard key={item.id} itemId={item.id} expiresAt={item.payload.hold.expiresAt} classId={heldClassId(item.payload)} revision={cardRevisionOf(item.payload)} />;
}

function HeldCard({ itemId, expiresAt, classId, revision }: { readonly revision: string | undefined; readonly itemId: string; readonly expiresAt: string; readonly classId: string | undefined }) {
  const [state, setState] = useState<HookApprovalState>('waiting');
  const [now, setNow] = useState(() => Date.now());
  /** The revision that the user read. A card that the app writes anew while it is open asks for a second look (0054 section 3.4). */
  const [read, setRead] = useState(revision);
  const changed = revision !== read;
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  useEffect(
    () =>
      api().subscribe((event) => {
        if (event.type === 'hooks.approval_changed' && event.itemId === itemId) setState(event.state);
      }),
    [itemId],
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const waitLeft = waitLeftText(expiresAt, now, classId);
  if (state !== 'waiting' || waitLeft === undefined) return null;

  const answer = async (behavior: 'allow' | 'deny'): Promise<void> => {
    setBusy(true);
    setFailure(undefined);
    const note = message.trim();
    const result = await api().invoke('hook_approval_answer', { itemId, behavior, ...(behavior === 'deny' && note !== '' ? { message: note } : {}), ...(behavior === 'allow' && revision !== undefined ? { revision } : {}) });
    setBusy(false);
    if (!result.ok) setFailure(result.error.code === 'refused' ? 'The request no longer waits; the session went on without this answer.' : result.error.message);
  };

  return (
    <div style={STYLE.body} data-testid="hook-approval">
      {classId !== undefined && <Hint data-testid="hook-approval-class">Class {classId}</Hint>}
      {failure !== undefined && (
        <Notice tone="warning" data-testid="hook-approval-failure">
          {failure}
        </Notice>
      )}
      {changed && <Notice tone="warning" data-testid="hook-approval-changed">The card changed while it was open. Read it again before you allow it.
        <Button size="sm" onClick={() => setRead(revision)} data-testid="hook-approval-reread">I read it again</Button>
      </Notice>}
      <div style={STYLE.buttons}>
        <Button variant="primary" disabled={busy || changed} onClick={() => void answer('allow')} data-testid="hook-approval-allow">
          Allow once
        </Button>
        <Button variant="danger-quiet" disabled={busy} onClick={() => void answer('deny')} data-testid="hook-approval-deny">
          Deny
        </Button>
      </div>
      <Hint data-testid="hook-approval-wait">{waitLeft}</Hint>
      <Disclosure label="Message with a denial" data-testid="hook-approval-deny-disclosure">
        <TextArea label="The agent reads it with the denial" value={message} maxLength={HOOK_DENY_MESSAGE_MAX} onChange={(event) => setMessage(event.target.value)} data-testid="hook-approval-message" />
      </Disclosure>
    </div>
  );
}
