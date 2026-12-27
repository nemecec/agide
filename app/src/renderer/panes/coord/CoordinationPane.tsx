import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { ACTION_ICONS, COORD_ICONS, TONE_ICONS } from '../../ui/icons';
import { Menu } from '../../ui/Menu';
import { Notice } from '../../ui/Notice';
import { Tab, TabList, TabPanel, Tabs } from '../../ui/Tabs';
import { Toolbar, ToolbarItem } from '../../ui/Toolbar';
import type { PaneProps } from '../paneTypes';
import { plainText } from '../review/plainText';
import { ResourceDialog } from '../settings/resources/ResourceDialog';
import { useTreeChoices } from '../settings/resources/useTreeChoices';
import { coordCall, failureText, readSettings, setCoordSettings, type Outcome } from './coordCommands';
import { holdable, USER_HOLD_REASON } from './coordModel';
import { HistoryTab } from './HistoryTab';
import { lockdirMark } from './lockdirModel';
import { MessagesTab, type MessageActions } from './MessagesTab';
import type { ResourceActions } from './ResourceDetail';
import { ResourcesTab } from './ResourcesTab';
import { useCoordPaneData } from './useCoordPaneData';
import { reloadCoordResources, useCoordResources, useNow } from './useCoordResources';
import { useLockdirState } from './useLockdirState';
import './coord.css';

type AcquireAnswer = { readonly status: 'granted' } | { readonly status: 'queued'; readonly lease: { readonly position?: number } } | { readonly status: 'refused'; readonly reason?: string; readonly message: string };

/** The refusal of the user's hold in the user's words; the service's message is written for agents. */
function refusalWords(reason: string | undefined, title: string, waits: boolean): string {
  if (reason === 'held') return `You hold another resource, and ${title} is not free. Release your hold first, or ask again when ${title} is free.`;
  if (reason === 'limit') return waits ? 'You already wait for a resource. Stop waiting first.' : 'You hold as many leases as Agide allows. Release one first.';
  if (reason === 'paused') return `${title} is paused.`;
  return `Agide did not give you ${title}.`;
}

/**
 * The Resources pane (`agide/coord`, 0050 section 5.11): the shared resources with their figures, holders and queues, the messages
 * between agent sessions, and the leases that ended. The user releases another holder's lease with a message, moves a request to the
 * front or cancels it, pauses a resource, holds an exclusive one for themselves, mutes or trusts a sender, and defines a resource.
 * Everything agents wrote shows as plain text.
 */
export function CoordinationPane(_props: PaneProps) {
  const { resources, loaded, error } = useCoordResources();
  const data = useCoordPaneData();
  const lockMark = lockdirMark(useLockdirState());
  const { folders } = useTreeChoices();
  const now = useNow();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [info, setInfo] = useState<string | undefined>(undefined);
  const [defining, setDefining] = useState(false);
  const titleOf = (sessionId: string): string | undefined => data.sessions.get(sessionId)?.title;

  const run = async (call: Promise<Outcome<unknown>>, after?: () => Promise<void>): Promise<boolean> => {
    const outcome = await call;
    setProblem(outcome.ok ? undefined : failureText(outcome));
    if (outcome.ok) setInfo(undefined);
    await (after ?? reloadCoordResources)();
    return outcome.ok;
  };

  const holdForMe = async (resourceId: string): Promise<boolean> => {
    const outcome = await coordCall<AcquireAnswer>('resource_acquire', { parts: [{ resourceId, amount: 1 }], reason: USER_HOLD_REASON, waitSeconds: 0 });
    await reloadCoordResources();
    if (!outcome.ok) {
      setProblem(failureText(outcome));
      return false;
    }
    setProblem(undefined);
    const answer = outcome.value;
    const title = plainText(resources.find((view) => view.definition.id === resourceId)?.definition.title ?? resourceId);
    setSelected(resourceId);
    if (answer.status === 'refused') {
      setProblem(refusalWords(answer.reason, title, resources.some((view) => view.own.some((lease) => lease.state === 'queued'))));
      return false;
    }
    setInfo(answer.status === 'granted' ? `You hold ${title} until you release it.` : `You wait for ${title}${answer.lease.position === undefined ? '' : ` at position ${answer.lease.position}`}. It is yours when the holder releases it.`);
    return true;
  };

  const resourceActions: ResourceActions = {
    revoke: async (leaseId, message, expected) => {
      const outcome = await coordCall('resource_lease_revoke', { leaseId, ...(message === '' ? {} : { message }), ...(expected === undefined ? {} : { expected }) });
      await reloadCoordResources();
      return outcome.ok ? undefined : failureText(outcome, 'That lease already ended.');
    },
    release: (leaseId) => run(coordCall('resource_release', { leaseId })),
    moveToFront: (leaseId) => run(coordCall('resource_queue_move', { leaseId })),
    setPaused: (resourceId, paused) => run(coordCall('resource_set_paused', { resourceId, paused })),
    holdForMe,
  };

  const messageActions: MessageActions = {
    mute: (sessionId, muted) => run(coordCall('message_mute_sender', { sessionId, muted }), data.reloadMessages),
    trust: async (leafId, trusted) => {
      // The list is sent whole, so it starts from the stored one: another view may have changed it since the pane read it.
      const fresh = await coordCall('coord_settings');
      const settings = fresh.ok ? readSettings(fresh.value) : undefined;
      if (settings === undefined) {
        setProblem(fresh.ok ? 'Agide answered no settings.' : failureText(fresh));
        return false;
      }
      const current = settings.trustedSenders;
      const next = trusted ? [...current.filter((id) => id !== leafId), leafId] : current.filter((id) => id !== leafId);
      return run(setCoordSettings({ trustedSenders: next }), data.reloadSettings);
    },
  };

  const canHold = holdable(resources);
  const failure = problem ?? error;
  return (
    <div className="coord-pane" data-testid="coord-pane">
      <header className="coord-header">
        <div className="coord-heading">
          <h2 className="coord-title">Resources</h2>
          {lockMark === undefined ? null : <Chip tone={lockMark.tone} {...(lockMark.tone === 'warning' ? { icon: TONE_ICONS.warning.icon } : {})} label={lockMark.label} data-testid="coord-lockdir" />}
        </div>
        <Toolbar aria-label="Resources" className="coord-toolbar">
          <ToolbarItem asChild>
            <Button size="sm" icon={ACTION_ICONS.add.icon} onClick={() => setDefining(true)} data-testid="coord-new">
              New resource…
            </Button>
          </ToolbarItem>
          <Menu
            trigger={
              <Button size="sm" chevron icon={COORD_ICONS.hold.icon} disabled={canHold.length === 0} data-testid="coord-hold-menu">
                Hold for me
              </Button>
            }
            align="start"
            entries={canHold.map((view) => ({ label: plainText(view.definition.title), run: () => void holdForMe(view.definition.id) }))}
          />
        </Toolbar>
      </header>
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="coord-problem">
          {failure}
        </Notice>
      )}
      {info === undefined ? null : (
        <Notice tone="info" data-testid="coord-info">
          {info}
        </Notice>
      )}
      <Tabs defaultValue="resources" className="coord-tabs">
        <TabList aria-label="Coordination views">
          <Tab value="resources" data-testid="coord-tab-resources">
            Resources
          </Tab>
          <Tab value="messages" data-testid="coord-tab-messages">
            Messages
          </Tab>
          <Tab value="history" data-testid="coord-tab-history">
            History
          </Tab>
        </TabList>
        <TabPanel value="resources">
          <ResourcesTab resources={resources} listed={loaded && error === undefined} settings={data.settings} history={data.history} selected={selected} onSelect={setSelected} now={now} titleOf={titleOf} actions={resourceActions} onNew={() => setDefining(true)} />
        </TabPanel>
        <TabPanel value="messages">
          {data.errors.messages === undefined ? null : (
            <Notice tone="warning" data-testid="coord-messages-problem">
              {data.errors.messages}
            </Notice>
          )}
          <MessagesTab messages={data.messages} muted={data.muted} mutedAssistant={data.mutedAssistant} trusted={data.settings?.trustedSenders} enabled={data.settings?.messages.enabled ?? true} sessions={data.sessions} actions={messageActions} />
        </TabPanel>
        <TabPanel value="history">
          {data.errors.history === undefined ? null : (
            <Notice tone="warning" data-testid="coord-history-problem">
              {data.errors.history}
            </Notice>
          )}
          <HistoryTab history={data.history} resources={resources} titleOf={titleOf} />
        </TabPanel>
      </Tabs>
      {defining ? (
        <ResourceDialog
          folders={folders}
          onSaved={() => {
            setDefining(false);
            void reloadCoordResources();
          }}
          onClose={() => setDefining(false)}
        />
      ) : null}
    </div>
  );
}
