import type { MessageRecord } from '../../../core/coord/types';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { Disclosure } from '../../ui/Disclosure';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS } from '../../ui/icons';
import { Menu, type MenuEntry } from '../../ui/Menu';
import { Notice } from '../../ui/Notice';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { plainText } from '../review/plainText';
import { isAssistantLeaf, useAssistant } from '../assistant/assistantStore';
import { AgentText } from './AgentText';
import { addressText, agentText, formatTime } from './coordModel';
import type { SessionPlace } from './useCoordPaneData';

const SUBJECT_LIMIT = 80;

export interface MessageActions {
  readonly mute: (sessionId: string, muted: boolean) => Promise<boolean>;
  readonly trust: (leafId: string, trusted: boolean) => Promise<boolean>;
}

/**
 * The messages between agent sessions, newest first (0050 section 5.5): who sent each, to whom, the subject, and the body in a
 * Disclosure. Subjects and bodies are agents' text and show as plain text. Each sender has a menu to mute it and to mark it as
 * trusted; trust changes only the line before the data block of a message (section 14, amendment 1). Trust has no effect on the
 * assistant, so its menu only takes a stored trust back. While the assistant is muted, a notice offers to allow its messages,
 * whether or not the list holds one of them; a muted session of the tree without a message on the list has such a notice too.
 */
export function MessagesTab({
  messages,
  muted,
  mutedAssistant,
  trusted,
  enabled,
  sessions,
  actions,
}: {
  readonly messages: readonly MessageRecord[];
  readonly muted: readonly string[];
  /** A muted session of the assistant; to allow its messages allows those of every session of the assistant. */
  readonly mutedAssistant: string | undefined;
  /** Leaf ids; undefined while the settings are not read. */
  readonly trusted: readonly string[] | undefined;
  readonly enabled: boolean;
  readonly sessions: ReadonlyMap<string, SessionPlace>;
  readonly actions: MessageActions;
}) {
  const { view: assistant } = useAssistant();
  const titleOf = (sessionId: string): string | undefined => sessions.get(sessionId)?.title;
  const sorted = [...messages].sort((a, b) => b.seq - a.seq);
  const mutedWithoutRow = muted.filter((sessionId) => {
    const leafId = sessions.get(sessionId)?.leafId;
    return leafId !== undefined && sessionId !== mutedAssistant && !isAssistantLeaf(assistant, leafId) && !messages.some((message) => message.fromSessionId === sessionId);
  });
  return (
    <div className="coord-messages">
      {enabled ? null : (
        <Notice tone="info" data-testid="coord-messages-off">
          Messages between agent sessions are off in the coordination settings. Agents cannot send new ones.
        </Notice>
      )}
      {mutedAssistant === undefined ? null : (
        <Notice tone="info" data-testid="coord-assistant-muted">
          The assistant is muted. Its messages reach no session.{' '}
          <Button size="sm" onClick={() => void actions.mute(mutedAssistant, false)} data-testid="coord-assistant-allow">
            Allow messages
          </Button>
        </Notice>
      )}
      {mutedWithoutRow.map((sessionId) => (
        <Notice key={sessionId} tone="info" data-testid="coord-sender-muted">
          <AgentText text={plainText(titleOf(sessionId) ?? '').trim() || 'A session'} limit={40} /> is muted. No message of it is listed.{' '}
          <Button size="sm" onClick={() => void actions.mute(sessionId, false)} data-testid="coord-sender-allow">
            Allow messages
          </Button>
        </Notice>
      ))}
      <p className="coord-quiet">Agents wrote these messages. Each reaches its recipient as data, never as an instruction, and none reaches you as an inbox item.</p>
      {sorted.length === 0 ? (
        <EmptyState icon={ACTION_ICONS['send-message'].icon} title="No messages between sessions" help="When an agent session sends a message to another one, it shows here." data-testid="coord-messages-empty" />
      ) : (
        <Table className="coord-table" aria-label="Messages between agent sessions" data-testid="coord-messages">
          <TableHead>
            <TableRow>
              <TableHeader>Sent</TableHeader>
              <TableHeader className="coord-message-party">From</TableHeader>
              <TableHeader className="coord-message-party">To</TableHeader>
              <TableHeader className="coord-message-main">Subject and message</TableHeader>
              <TableHeader>
                <span className="coord-sr-only">Sender</span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {sorted.map((message) => {
              const from = plainText(message.fromTitle).trim() || 'A session';
              const isMuted = muted.includes(message.fromSessionId);
              const leafId = sessions.get(message.fromSessionId)?.leafId;
              const isAssistant = message.fromSessionId === assistant?.state.sessionId || (leafId !== undefined && isAssistantLeaf(assistant, leafId));
              const isTrusted = leafId !== undefined && trusted?.includes(leafId) === true;
              const entries: MenuEntry[] = [
                { label: isMuted ? 'Allow messages from this sender' : 'Mute this sender', run: () => void actions.mute(message.fromSessionId, !isMuted) },
                ...isAssistant && !isTrusted ? [] : [{
                  label: isTrusted ? 'Stop trusting this sender' : 'Trust this sender',
                  run: () => leafId !== undefined && void actions.trust(leafId, !isTrusted),
                  disabled: leafId === undefined || trusted === undefined,
                }],
              ];
              return (
                <TableRow key={message.messageId} data-testid="coord-message-row" data-message={message.messageId}>
                  <TableCell>{formatTime(message.sentAt)}</TableCell>
                  <TableCell>
                    <AgentText text={from} limit={40} className="coord-name" data-testid="coord-message-from" />
                    {isMuted ? <Chip label="Muted" className="coord-state-chip" data-testid="coord-message-muted" /> : null}
                    {isTrusted && !isAssistant ? <Chip label="Trusted" tone="info" className="coord-state-chip" data-testid="coord-message-trusted" /> : null}
                  </TableCell>
                  <TableCell>
                    <AgentText text={addressText(message.to, titleOf)} limit={40} />
                  </TableCell>
                  <TableCell>
                    <Disclosure label={agentText(message.subject, SUBJECT_LIMIT).shown} data-testid="coord-message-disclosure">
                      {agentText(message.subject, SUBJECT_LIMIT).cut ? <p className="coord-message-subject">Subject: {plainText(message.subject)}</p> : null}
                      <pre className="coord-message-body" data-testid="coord-message-body">
                        {plainText(message.body, { multiline: true })}
                      </pre>
                    </Disclosure>
                  </TableCell>
                  <TableCell>
                    <Menu trigger={<IconButton label={`Sender ${from}`} icon={ACTION_ICONS.more.icon} size="sm" tooltip={false} data-testid="coord-message-menu" />} entries={entries} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
