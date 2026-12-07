import { TONE_ICONS } from '../../ui/icons';
import { Chip } from '../../ui/Chip';
import { findStep } from './setupModel';
import { useSetupStatus } from './setupStore';

/**
 * The mark after the title of a setup leaf: done for a step that is done, "Not needed" for a leaf whose step the status of
 * this profile does not list (a profile with no copy step keeps no such leaf, but an older one may). The reminders and the view carry the other states.
 */
export function SetupDecorations({ surfaceId }: { readonly surfaceId: string }) {
  const status = useSetupStatus();
  if (status === undefined) return null;
  const step = findStep(status.steps, surfaceId);
  if (step === undefined) return <Chip label="Not needed" title="Not needed for this profile" data-testid="setup-not-needed-mark" />;
  if (step.state !== 'done') return null;
  return <Chip tone="success" icon={TONE_ICONS.success.icon} label="Done" iconOnly data-testid="setup-done-mark" />;
}
