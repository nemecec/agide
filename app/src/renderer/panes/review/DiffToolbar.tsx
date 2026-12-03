import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, REVIEW_ICONS } from '../../ui/icons';
import { Menu, type MenuEntry } from '../../ui/Menu';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Switch } from '../../ui/Switch';
import { Toolbar, ToolbarItem, ToolbarSeparator } from '../../ui/Toolbar';
import type { NavigateAction } from './walkModel';

export interface DiffToolbarProps {
  readonly sideBySide: boolean;
  readonly collapse: boolean;
  /** Rung E only: the line-by-line walk. */
  readonly walkAvailable: boolean;
  readonly walk: boolean;
  readonly sincePrevious: boolean;
  /** The changeset replaced an earlier one, so there is something to compare with. */
  readonly hasPrevious: boolean;
  readonly canMarkFile: boolean;
  readonly canOpenInWorktree: boolean;
  onNavigate(action: NavigateAction): void;
  onSideBySide(on: boolean): void;
  onCollapse(on: boolean): void;
  onWalk(on: boolean): void;
  onSincePrevious(on: boolean): void;
  onMarkFile(): void;
  onOpenInWorktree(): void;
}

/** The controls above the diff (0047 section 5.7): hunk and file steps, the layout of the diff, the walk of rung E and a menu with the rarer actions. */
export function DiffToolbar(props: DiffToolbarProps) {
  const entries: MenuEntry[] = [
    { label: props.sincePrevious ? 'Show the changes of this changeset' : 'Changes since the previous changeset', disabled: !props.hasPrevious || (props.walk && !props.sincePrevious), run: () => props.onSincePrevious(!props.sincePrevious) },
    { label: 'Open in worktree', disabled: !props.canOpenInWorktree, run: props.onOpenInWorktree },
    { label: 'Mark file seen', disabled: !props.canMarkFile, run: props.onMarkFile },
  ];
  return (
    <div className="review-diff-toolbar">
      <Toolbar aria-label="Diff controls" className="review-toolbar">
        <ToolbarItem asChild>
          <IconButton label="Previous hunk" icon={REVIEW_ICONS['previous-hunk'].icon} shortcut="K" data-testid="review-previous-hunk" onClick={() => props.onNavigate('previous-hunk')} />
        </ToolbarItem>
        <ToolbarItem asChild>
          <IconButton label="Next hunk" icon={REVIEW_ICONS['next-hunk'].icon} shortcut="J" data-testid="review-next-hunk" onClick={() => props.onNavigate('next-hunk')} />
        </ToolbarItem>
        <ToolbarItem asChild>
          <IconButton label="Previous file" icon={REVIEW_ICONS['previous-file'].icon} shortcut="Shift+K" data-testid="review-previous-file" onClick={() => props.onNavigate('previous-file')} />
        </ToolbarItem>
        <ToolbarItem asChild>
          <IconButton label="Next file" icon={REVIEW_ICONS['next-file'].icon} shortcut="Shift+J" data-testid="review-next-file" onClick={() => props.onNavigate('next-file')} />
        </ToolbarItem>
        <ToolbarSeparator />
        <SegmentedControl
          aria-label="Diff layout"
          value={props.sideBySide ? 'side' : 'inline'}
          onValueChange={(value) => props.onSideBySide(value === 'side')}
          segments={[
            { value: 'side', label: 'Side by side', testId: 'review-layout-side' },
            { value: 'inline', label: 'Inline', testId: 'review-layout-inline' },
          ]}
        />
        <ToolbarItem asChild>
          <IconButton
            label={props.collapse ? 'Show unchanged lines' : 'Collapse unchanged lines'}
            icon={REVIEW_ICONS['collapse-unchanged'].icon}
            shortcut="U"
            aria-pressed={props.collapse}
            disabled={props.walk}
            data-testid="review-collapse"
            onClick={() => props.onCollapse(!props.collapse)}
          />
        </ToolbarItem>
        {props.walkAvailable ? <Switch checked={props.walk} onCheckedChange={props.onWalk} label="Line by line" data-testid="review-walk-switch" /> : null}
        <Menu
          trigger={
            <ToolbarItem asChild>
              <IconButton label="More diff actions" icon={ACTION_ICONS.more.icon} data-testid="review-diff-menu" />
            </ToolbarItem>
          }
          entries={entries}
        />
      </Toolbar>
    </div>
  );
}
