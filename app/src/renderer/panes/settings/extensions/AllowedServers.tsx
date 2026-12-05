import { useState } from 'react';
import type { HostPattern } from '../../../../core/browser/extensions/types';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/Field';
import { IconButton } from '../../../ui/IconButton';
import { ACTION_ICONS } from '../../../ui/icons';
import { addHost, removeHost } from './model';

export interface AllowedServersProps {
  readonly hosts: readonly HostPattern[];
  /** Saves the list; resolves true when it was saved. */
  readonly onChange: (hosts: HostPattern[]) => Promise<boolean>;
  /** A change is being applied: the controls wait, since the next list is built from the state after it. */
  readonly disabled: boolean;
}

/** The host patterns that the extension's own requests may reach, with a field to add one. A pattern is checked here before it is sent. */
export function AllowedServers({ hosts, onChange, disabled }: AllowedServersProps) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);

  const add = async (): Promise<void> => {
    const edit = addHost(hosts, text);
    if (!edit.ok) {
      setError(edit.message);
      return;
    }
    setError(undefined);
    if (await onChange(edit.hosts)) setText('');
  };

  return (
    <div className="extension-hosts" data-testid="extension-hosts">
      <h4>Allowed servers</h4>
      {hosts.length === 0 ? (
        <p className="extension-note">No server is allowed, so the extension cannot reach any.</p>
      ) : (
        <ul className="extension-host-list">
          {hosts.map((pattern) => (
            <li key={pattern}>
              <code>{pattern}</code>
              <IconButton label={`Remove ${pattern}`} icon={ACTION_ICONS.remove.icon} size="sm" disabled={disabled} onClick={() => void onChange(removeHost(hosts, pattern))} />
            </li>
          ))}
        </ul>
      )}
      <form
        className="extension-host-add"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <TextField label="Add a server" placeholder="*.example.com" mono value={text} error={error} disabled={disabled} onChange={(event) => setText(event.target.value)} data-testid="extension-host-input" />
        <Button type="submit" size="sm" icon={ACTION_ICONS.add.icon} aria-label="Add server" disabled={disabled}>
          Add
        </Button>
      </form>
    </div>
  );
}
