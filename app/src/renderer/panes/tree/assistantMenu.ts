import type { AssistantStateView } from '../../../core/assistant/types';
import { ACTION_ICONS, PANE_ICONS } from '../../ui/icons';
import type { MenuEntry } from '../ContextMenu';

interface Actions {
  activity(): void;
  startFresh(): void;
  turnOn(): void;
  turnOff(): void;
  remove(): void;
}

export function assistantMenuEntries(view: AssistantStateView | undefined, actions: Actions): MenuEntry[] {
  const offered = view?.offered ?? false;
  const enabled = view?.state.enabled ?? true;
  const entries: MenuEntry[] = [{ label: 'Activity', icon: PANE_ICONS['agent-history'].icon, run: actions.activity }];
  if (offered) entries.push({ label: 'Start fresh', icon: ACTION_ICONS.reload.icon, disabled: !enabled, run: actions.startFresh });
  if (enabled) entries.push({ label: 'Turn off', icon: ACTION_ICONS.stop.icon, run: actions.turnOff });
  else if (view?.status === 'blocked') entries.push({ label: 'Try again', icon: ACTION_ICONS.stop.icon, run: actions.turnOff });
  else if (offered) entries.push({ label: 'Turn on', icon: ACTION_ICONS.resume.icon, run: actions.turnOn });
  entries.push({ label: 'Turn off and remove…', icon: ACTION_ICONS.remove.icon, danger: true, run: actions.remove });
  return entries.map((entry, index) => (index === 0 ? { ...entry, separated: true } : entry));
}
