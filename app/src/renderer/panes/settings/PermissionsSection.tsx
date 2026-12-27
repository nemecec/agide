import { srtHostNotice } from '../../../core/permissions/hosts';
import { useEffect, useState } from 'react';
import { launchesBashSandbox, type HookSettingsView } from '../../../core/hooks/hookSettingsView';
import type { PermissionOptions } from '../../../core/permissions/options';
import type { DefaultPermissionMode, PermissionSettings } from '../../../core/permissions/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Disclosure } from '../../ui/Disclosure';
import { Field, TextArea } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Select } from '../../ui/Select';
import { Switch } from '../../ui/Switch';
import './settings.css';
import { networkSentence, OUTWARD_MODES, parseHostLines, withOutwardMode } from './permissionsModel';

/** The risk text of the loopback row, for the form of the entry the build writes (0043 section 4.1). */
export const LOOPBACK_HINT: Readonly<Record<HookSettingsView['loopbackForm'], string>> = {
  host: 'Sandboxed commands of agents can then connect to every service on this Mac that listens on 127.0.0.1, not only Agide. Off: approvals from the inbox and the mode source do not work in this profile.',
  port: 'Sandboxed commands of agents can then connect to the port Agide listens on; other services on this Mac stay closed to them. Off: approvals from the inbox and the mode source do not work in this profile.',
};

/**
 * Permissions section (0028 section 1): the default mode with a sentence per mode, how outward actions are handled,
 * the Bash sandbox with its host lists and the loopback row for hooks, the folder-trust setting, and what the mode allows.
 */
export function PermissionsSection() {
  const [options, setOptions] = useState<PermissionOptions | undefined>(undefined);
  const [settings, setSettings] = useState<PermissionSettings | undefined>(undefined);
  const [allow, setAllow] = useState('');
  const [deny, setDeny] = useState('');
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [hooks, setHooks] = useState<HookSettingsView | undefined>(undefined);
  const [loopback, setLoopback] = useState<boolean | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  /** The form as it was saved last, as text. */
  const [saved, setSaved] = useState<string | undefined>(undefined);

  useEffect(() => {
    // Without the hook settings the section still works; it only leaves out the loopback row.
    void api()
      .invoke<HookSettingsView>('hooks_settings', {})
      .then((result) => {
        if (!result.ok || result.value === undefined) return;
        setHooks(result.value);
        setLoopback(result.value.bashSandboxLoopback);
      })
      .catch(() => undefined);
    void api()
      .invoke<PermissionOptions>('permissions_options', {})
      .then((result) => {
        if (!result.ok) return setMessage(result.error.message);
        setOptions(result.value);
        setSettings(result.value.settings);
        setAllow(result.value.settings.network.allow.join('\n'));
        setDeny(result.value.settings.network.deny.join('\n'));
      });
  }, []);

  if (options === undefined || settings === undefined) {
    return (
      <section className="settings-section" data-testid="settings-permissions">
        <h3>Permissions</h3>
        <p>{message ?? 'Loading.'}</p>
      </section>
    );
  }

  const hosts = { allow: parseHostLines(allow), deny: parseHostLines(deny) };
  const form: PermissionSettings = { ...settings, network: { ...settings.network, ...hosts } };
  const formText = JSON.stringify([form, loopback]);

  const save = async (): Promise<void> => {
    const result = await api().invoke('permissions_set', { settings: form });
    if (!result.ok) return setMessage(result.error.message);
    // Only the hosts come from the text fields; the rest of the form can have changed since the press.
    setSettings((current) => current && { ...current, network: { ...current.network, ...hosts } });
    if (hooks !== undefined && loopback !== undefined && loopback !== hooks.bashSandboxLoopback) {
      const stored = await api().invoke<HookSettingsView>('hooks_settings_set', { bashSandboxLoopback: loopback });
      if (!stored.ok) return setMessage(stored.error.message);
      setHooks(stored.value);
    }
    setMessage(undefined);
    setSaved(formText);
  };
  const press = (): void => {
    setSaving(true);
    void save().catch((failure: unknown) => setMessage(failure instanceof Error ? failure.message : String(failure))).finally(() => setSaving(false));
  };
  const status = message ?? (!saving && saved === formText ? 'Saved. New and resumed sessions use it.' : undefined);
  const current = options.modes.find((mode) => mode.id === settings.defaultMode);
  // The options do not name the provider; they offer bypass under `srt` only.
  const underSrt = options.bypassOffered;

  return (
    <section className="settings-section" data-testid="settings-permissions">
      <h3>Permissions</h3>
      <Field label="Mode of new sessions">
        {(control) => (
          <Select
            {...control}
            data-testid="permissions-default-mode"
            value={settings.defaultMode}
            onValueChange={(value) => setSettings({ ...settings, defaultMode: value as DefaultPermissionMode })}
            options={options.modes.filter((mode) => mode.id !== 'bypassPermissions').map((mode) => ({ value: mode.id, label: mode.label }))}
          />
        )}
      </Field>
      <Hint data-testid="permissions-mode-sentence">{current?.sentence}</Hint>
      <Hint>A session can pick another mode when it starts. Bypass is offered only inside a provider that limits files and the network of the whole process.</Hint>
      <Checkbox
        data-testid="permissions-sandbox"
        checked={settings.network.bashSandbox}
        onCheckedChange={(checked) => setSettings({ ...settings, network: { ...settings.network, bashSandbox: checked } })}
        label="Limit Bash commands to the allowed hosts"
      />
      <Hint data-testid="permissions-network">{networkSentence(settings)}</Hint>
      {hooks !== undefined && loopback !== undefined && launchesBashSandbox(hooks, settings) ? (
        <>
          <Switch data-testid="permissions-hooks-loopback" checked={loopback} onCheckedChange={setLoopback} label="Let hooks reach Agide on 127.0.0.1" />
          <Hint data-testid="permissions-hooks-loopback-hint">{LOOPBACK_HINT[hooks.loopbackForm]}</Hint>
        </>
      ) : null}
      <TextArea label="Allowed hosts, one per line" aria-label="Allowed hosts" mono value={allow} rows={4} onChange={(e) => setAllow(e.target.value)} />
      <TextArea label="Denied hosts, one per line" aria-label="Denied hosts" mono value={deny} rows={2} onChange={(e) => setDeny(e.target.value)} />
      {underSrt ? (
        <>
          <Hint data-testid="permissions-denied-notice">{srtHostNotice(parseHostLines(deny), true)}</Hint>
          <Hint data-testid="permissions-allowed-notice">{srtHostNotice(parseHostLines(allow), false)}</Hint>
        </>
      ) : null}
      <Checkbox checked={settings.trustAppCreatedFolders} onCheckedChange={(checked) => setSettings({ ...settings, trustAppCreatedFolders: checked })} label="Answer Claude's folder-trust question for folders the app creates" />
      <Disclosure label="Outward actions">
        <ul className="settings-outward">
          {options.classes
            .filter((row) => row.id !== 'read' && row.id !== 'mcp.other.read')
            .map((row) => (
              <li key={row.id}>
                <span>{row.title}</span>
                <Select
                  aria-label={row.title}
                  value={settings.outward?.[row.id] ?? row.defaultMode}
                  onValueChange={(value) => setSettings(withOutwardMode(settings, row.id, value as (typeof OUTWARD_MODES)[number], row.defaultMode))}
                  options={OUTWARD_MODES.map((mode) => ({ value: mode, label: mode }))}
                />
              </li>
            ))}
        </ul>
      </Disclosure>
      {options.runsAsUser ? <Hint data-testid="permissions-runs-as-user">Agents run as your user on this computer and can read what your user can read.</Hint> : null}
      <div className="settings-actions">
        {status ? <Hint role="status">{status}</Hint> : null}
        <Button variant="primary" loading={saving} data-testid="permissions-save" onClick={press}>
          Save permissions
        </Button>
      </div>
    </section>
  );
}
