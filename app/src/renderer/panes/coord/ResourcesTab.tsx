import type { CoordSettings } from '../../../core/coord/settings';
import type { Lease } from '../../../core/coord/types';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { EmptyState } from '../../ui/EmptyState';
import { PANE_ICONS } from '../../ui/icons';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { plainText } from '../review/plainText';
import { AgentText } from './AgentText';
import { exclusiveState, holderName, KIND_WORDS, resourceMeter, sortHolders, sortResources, type PaneResourceView } from './coordModel';
import { ResourceDetail, type ResourceActions } from './ResourceDetail';
import { ResourceMeterBar } from './ResourceMeterBar';

/**
 * The table of resources with the meter, the holders and the queue length, and the detail Card of the chosen one. The empty state
 * shows only for a list that was read without an error; before that, and after a failed first read, the tab is empty.
 */
export function ResourcesTab({
  resources,
  listed,
  settings,
  history,
  selected,
  onSelect,
  now,
  titleOf,
  actions,
  onNew,
}: {
  readonly resources: readonly PaneResourceView[];
  /** The list was read and the last read did not fail. */
  readonly listed: boolean;
  /** For how often the measurers read; the defaults while unread. */
  readonly settings: CoordSettings | undefined;
  readonly history: readonly Lease[];
  readonly selected: string | undefined;
  readonly onSelect: (resourceId: string) => void;
  readonly now: number;
  readonly titleOf: (sessionId: string) => string | undefined;
  readonly actions: ResourceActions;
  readonly onNew: () => void;
}) {
  if (resources.length === 0) {
    if (!listed) return null;
    return (
      <EmptyState
        icon={PANE_ICONS.coord.icon}
        title="No shared resources"
        help="Define a resource that agent sessions take turns on, such as a desktop for end-to-end tests or a test device."
        action={
          <Button size="sm" onClick={onNew} data-testid="coord-empty-new">
            New resource…
          </Button>
        }
        data-testid="coord-empty"
      />
    );
  }
  const sorted = sortResources(resources);
  const shown = sorted.find((view) => view.definition.id === selected) ?? sorted[0];
  return (
    <div className="coord-resources">
      <Table className="coord-table" aria-label="Shared resources" data-testid="coord-resources">
        <TableHead>
          <TableRow>
            <TableHeader>Resource</TableHeader>
            <TableHeader>Kind</TableHeader>
            <TableHeader>Use</TableHeader>
            <TableHeader>Holders</TableHeader>
            <TableHeader numeric>Waiting</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {sorted.map((view) => {
            const meter = resourceMeter(view, now, settings);
            const holders = sortHolders(view.holders).map(holderName);
            const isShown = view.definition.id === shown?.definition.id;
            return (
              <TableRow key={view.definition.id} selected={isShown} data-testid="coord-resource-row" data-resource={view.definition.id}>
                <TableCell>
                  <button type="button" className="coord-row-open" aria-current={isShown || undefined} onClick={() => onSelect(view.definition.id)} data-testid="coord-resource-open">
                    {plainText(view.definition.title)}
                  </button>
                  <span className="coord-cell-note">{view.definition.paused ? `${view.definition.id}, paused` : view.definition.id}</span>
                </TableCell>
                <TableCell>
                  <Chip label={KIND_WORDS[view.definition.kind]} data-testid="coord-kind" />
                </TableCell>
                <TableCell>{meter === undefined ? <span data-testid="coord-exclusive-state">{exclusiveState(view)}</span> : <ResourceMeterBar meter={meter} data-testid="coord-meter" />}</TableCell>
                <TableCell>{holders.length === 0 ? <span className="coord-quiet">None</span> : <AgentText text={holders.join(', ')} limit={48} data-testid="coord-holders-cell" />}</TableCell>
                <TableCell numeric data-testid="coord-waiting">
                  {view.queueLength}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {shown === undefined ? null : <ResourceDetail key={shown.definition.id} view={shown} resources={resources} history={history} now={now} titleOf={titleOf} actions={actions} />}
    </div>
  );
}
