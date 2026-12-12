import { api } from '../../api';
import type { ProfileListEntry } from '../../panes/profileModel';
import { Button } from '../../ui/Button';
import { displayText } from './model';

export function OpenProfile({ profile, fail }: { profile: ProfileListEntry | undefined; fail: (message: string) => void }) {
  if (!profile || profile.running) return null;
  const open = async () => {
    const result = await api().invoke('profile_open', { id: profile.id });
    if (!result.ok) fail('Could not open the target profile.');
  };
  return <Button size="sm" onClick={() => void open()}>Open profile {displayText(profile.name)}</Button>;
}
