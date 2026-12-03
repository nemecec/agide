import { Chip } from '../../ui/Chip';
import { useMount } from './useMount';
import './mounts.css';

/**
 * Marks after a mount leaf's title in the tree (0044 section 4.9): a Chip "read-write" while the mount takes the user's saves, and
 * a mark for a root that is missing, moved or refused. A read-only mount in good state has no mark.
 */
export function MountDecorations({ surfaceId }: { readonly surfaceId: string }) {
  const mount = useMount(surfaceId);
  if (mount === undefined) return null;
  const broken = mount.state !== 'ok';
  if (mount.mode !== 'read_write' && !broken) return null;
  return (
    <span className="mount-decorations" data-testid="mount-decorations">
      {mount.mode === 'read_write' ? <Chip tone="warning" label="read-write" data-testid="mount-chip-read-write" /> : null}
      {broken ? <Chip tone={mount.state === 'refused' ? 'danger' : 'warning'} label={mount.state} data-testid="mount-chip-state" /> : null}
    </span>
  );
}
