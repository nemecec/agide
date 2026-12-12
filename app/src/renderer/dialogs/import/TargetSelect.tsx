import { Select } from 'radix-ui';
import { overlayRoot } from '../../ui/overlayRoot';
import type { Target } from './commands';
import { canUseTarget, displayText } from './model';

export function TargetSelect({ profiles, value, choose }: { profiles: Target[]; value: string; choose: (value: string) => void }) {
  const label = (profile: Target) => <span className="import-profile"><span className="import-swatch" style={{ backgroundColor: profile.colour }} />
    {displayText(profile.name)} {profile.loginEmail && <small>{displayText(profile.loginEmail)}</small>}
    {profile.unavailable && <small>{displayText(profile.unavailable)}</small>}</span>;
  const target = profiles.find(p => p.id === value);
  return <div><label id="import-target-label" className="ui-field-label">Import into profile</label>
    <Select.Root value={value} onValueChange={choose}>
      <Select.Trigger aria-labelledby="import-target-label" className="ui-select-trigger"><Select.Value>{target && label(target)}</Select.Value><Select.Icon /></Select.Trigger>
      <Select.Portal container={overlayRoot()}><Select.Content className="ui-select-content" position="popper">
        <Select.Viewport>{profiles.map(profile => <Select.Item className="ui-select-item" value={profile.id} key={profile.id}
          disabled={!canUseTarget(profile)}><Select.ItemText>{label(profile)}</Select.ItemText></Select.Item>)}</Select.Viewport>
      </Select.Content></Select.Portal>
    </Select.Root>
  </div>;
}
