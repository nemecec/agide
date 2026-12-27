import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CoordSettings } from '../../../core/coord/settings';
import { LEASE_LOG_DAYS, type Lease, type MessageRecord } from '../../../core/coord/types';
import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import { api } from '../../api';
import { useTreeNodes } from '../useTreeNodes';
import { coordCall, failureText, onCoordSettingsSaved, readLeases, readMessages, readMuted, readMutedAssistant, readSettings } from './coordCommands';

const HISTORY_LIMIT = 200;
const MESSAGE_LIMIT = 200;

export interface SessionPlace {
  readonly title: string;
  readonly leafId: string;
}

export interface CoordPaneData {
  readonly history: readonly Lease[];
  readonly messages: readonly MessageRecord[];
  readonly muted: readonly string[];
  /** A muted session of the assistant, present or former; undefined while the assistant is not muted. */
  readonly mutedAssistant: string | undefined;
  readonly settings: CoordSettings | undefined;
  /** Why the history, the messages or the settings could not be read, by part. */
  readonly errors: { readonly history?: string; readonly messages?: string; readonly settings?: string };
  /** The leaf and its title for each session the tree shows. */
  readonly sessions: ReadonlyMap<string, SessionPlace>;
  readonly reloadHistory: () => Promise<void>;
  readonly reloadMessages: () => Promise<void>;
  readonly reloadSettings: () => Promise<void>;
}

/**
 * The parts of the pane besides the resource list: the history of ended leases (read again when a lease ends), the messages between
 * sessions (read again when one is sent), the coordination settings (for the trusted senders; read again when they change, in this
 * window or another) and the session titles of the tree.
 */
export function useCoordPaneData(): CoordPaneData {
  const { nodes } = useTreeNodes();
  const [history, setHistory] = useState<readonly Lease[]>([]);
  const [messages, setMessages] = useState<readonly MessageRecord[]>([]);
  const [muted, setMuted] = useState<readonly string[]>([]);
  const [mutedAssistant, setMutedAssistant] = useState<string | undefined>(undefined);
  const [settings, setSettings] = useState<CoordSettings | undefined>(undefined);
  const [errors, setErrors] = useState<CoordPaneData['errors']>({});
  const live = useRef(true);
  /** A ticket per part: an answer that arrives after a newer read of the same part started is ignored. */
  const tickets = useRef({ history: 0, messages: 0, settings: 0 });
  const noteError = useCallback((part: keyof CoordPaneData['errors'], message: string | undefined) => {
    if (!live.current) return;
    setErrors((current) => {
      if (current[part] === message) return current;
      const next = { ...current };
      if (message === undefined) delete next[part];
      else next[part] = message;
      return next;
    });
  }, []);

  const reloadHistory = useCallback(async () => {
    const since = new Date(Date.now() - LEASE_LOG_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const ticket = ++tickets.current.history;
    const outcome = await coordCall('coord_lease_log', { since, limit: HISTORY_LIMIT });
    if (!live.current || ticket !== tickets.current.history) return;
    if (outcome.ok) setHistory(readLeases(outcome.value));
    noteError('history', outcome.ok ? undefined : failureText(outcome));
  }, [noteError]);

  const reloadMessages = useCallback(async () => {
    const ticket = ++tickets.current.messages;
    const outcome = await coordCall('message_list', { limit: MESSAGE_LIMIT });
    if (!live.current || ticket !== tickets.current.messages) return;
    if (outcome.ok) {
      setMessages(readMessages(outcome.value));
      setMuted(readMuted(outcome.value));
      setMutedAssistant(readMutedAssistant(outcome.value));
    }
    noteError('messages', outcome.ok ? undefined : failureText(outcome));
  }, [noteError]);

  const reloadSettings = useCallback(async () => {
    const ticket = ++tickets.current.settings;
    const outcome = await coordCall('coord_settings');
    if (!live.current || ticket !== tickets.current.settings) return;
    if (outcome.ok) setSettings(readSettings(outcome.value));
    noteError('settings', outcome.ok ? undefined : failureText(outcome));
  }, [noteError]);

  useEffect(() => {
    live.current = true;
    void reloadHistory();
    void reloadMessages();
    void reloadSettings();
    const off = api().subscribe((event) => {
      if (event.type === 'coord.lease_changed' && event.state === 'ended') void reloadHistory();
      else if (event.type === 'coord.message_sent') void reloadMessages();
      else if (event.type === 'coord.settings_changed') void reloadSettings();
    });
    const offSettings = onCoordSettingsSaved(() => void reloadSettings());
    return () => {
      live.current = false;
      off();
      offSettings();
    };
  }, [reloadHistory, reloadMessages, reloadSettings]);

  const sessions = useMemo(() => {
    const map = new Map<string, SessionPlace>();
    for (const node of nodes) if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION) map.set(node.surfaceId, { title: node.title, leafId: node.id });
    return map;
  }, [nodes]);

  return { history, messages, muted, mutedAssistant, settings, errors, sessions, reloadHistory, reloadMessages, reloadSettings };
}
