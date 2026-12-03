import { useState } from 'react';
import { Hint } from '../../ui/Hint';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { Popover } from '../../ui/Popover';
import { Switch } from '../../ui/Switch';
import { callCommand } from '../notes/commandCall';
import { plainText } from '../review/plainText';
import { tierLine } from './mountModel';
import { useMount } from './useMount';
import './mounts.css';

/**
 * The popover of a mount (0044 sections 4.8, 4.9 and 4.11): read-write for the user's own editor, agent reads, hidden files, the
 * hints about what the switches do and do not govern, and the entry count with the watch tier.
 */
export function MountSettings({ mountId }: { readonly mountId: string }) {
  const mount = useMount(mountId);
  const [failure, setFailure] = useState<string>();
  if (mount === undefined) return null;
  const run = async (id: string, input: Record<string, unknown>): Promise<void> => {
    const result = await callCommand(id, { mountId, ...input });
    setFailure(result.ok ? undefined : result.message);
  };
  return (
    <Popover title="Mount settings" trigger={<IconButton label="Mount settings" icon={ACTION_ICONS.settings.icon} data-testid="mount-settings" />}>
      <div className="mount-settings" data-testid="mount-settings-panel">
        <Switch checked={mount.mode === 'read_write'} onCheckedChange={(on) => void run('mount_set_mode', { mode: on ? 'read_write' : 'read' })} label="Read-write" data-testid="mount-switch-write" />
        <Switch checked={mount.agentAccess === 'read'} onCheckedChange={(on) => void run('mount_set_agent_access', { access: on ? 'read' : 'off' })} label="Agents can read" data-testid="mount-switch-agents" />
        <Hint>Agents can ask you to read or write here; you decide each time.</Hint>
        <Switch checked={mount.showHidden} onCheckedChange={(on) => void run('mount_set_show_hidden', { show: on })} label="Show hidden files" data-testid="mount-switch-hidden" />
        <Hint>Agents' own file tools are governed by their sandbox, not by this switch.</Hint>
        <Hint data-testid="mount-tier-line" data-tier={mount.watchTier}>
          {tierLine(mount)}
        </Hint>
        {failure === undefined ? null : (
          <Notice tone="danger" data-testid="mount-settings-failure">
            {plainText(failure)}
          </Notice>
        )}
      </div>
    </Popover>
  );
}
