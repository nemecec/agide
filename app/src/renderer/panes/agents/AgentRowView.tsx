import { plainText } from '../review/plainText';
import type { AgentNodeView } from '../../../core/agents/view';
import { api } from '../../api';
import { Chip } from '../../ui/Chip';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, STATUS_ICONS, STATUS_TONES, SURFACE_ICONS, type StatusKind } from '../../ui/icons';
import { selectAgent } from './agentsStore';
import { elapsedSeconds, formatDuration, outcomeText, rowDetail } from './format';

const STATE_STATUS: Record<AgentNodeView['state'], StatusKind> = { running: 'busy', waiting: 'waiting', done: 'done', failed: 'failed' };
const SLOT = 16;
const GAP = 6;

/** One agent row under a session leaf: agent icon, label, status chip, last tool or unusual outcome, elapsed time. */
export function AgentRowView({ agent, level, now, selected }: { agent: AgentNodeView; level: number; now: number; selected: boolean }) {
  const ended = agent.state === 'done' || agent.state === 'failed';
  const detail = rowDetail(agent);
  const tooltip = ended ? outcomeText(agent) : (detail || agent.state);
  const status = STATE_STATUS[agent.state];
  const select = (): void => selectAgent(selected ? undefined : { sessionId: agent.sessionId, agentKey: agent.agentKey });
  return (
    <div
      className="agent-row"
      role="treeitem"
      aria-selected={selected}
      data-testid="agent-row"
      data-state={agent.state}
      data-agent={agent.agentKey}
      data-selected={selected}
      style={{ paddingLeft: 4 + (level + 1) * 14 + SLOT + GAP }}
      title={plainText(`${agent.label} - ${tooltip}`)}
      onClick={select}
    >
      <Icon icon={SURFACE_ICONS.agent.icon} size="sm" className="agent-icon" />
      <span className="agent-label">{plainText(agent.label)}</span>
      <Chip className="agent-status" tone={STATUS_TONES[status]} icon={STATUS_ICONS[status].icon} spin={status === 'busy'} label={agent.state} data-testid="agent-mark" />
      {agent.origin === 'app-started' ? (
        <span className="agent-origin" title="started by the app">
          app
        </span>
      ) : null}
      {detail ? <span className="agent-detail">{plainText(detail)}</span> : null}
      <span className="agent-elapsed">{formatDuration(elapsedSeconds(agent, now))}</span>
      {agent.state === 'failed' ? (
        <IconButton
          className="agent-dismiss"
          variant="danger-quiet"
          size="sm"
          icon={ACTION_ICONS.close.icon}
          label={`Dismiss ${plainText(agent.label)}`}
          onClick={(event) => {
            event.stopPropagation();
            // The tree shows the selected agent in any case, so a dismissed one is not selected.
            if (selected) selectAgent(undefined);
            void api().invoke('agents_dismiss', { sessionId: agent.sessionId, agentKey: agent.agentKey });
          }}
        />
      ) : null}
    </div>
  );
}
