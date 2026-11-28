import type { LeafNode } from '../../../core/tree/types';
import { EmptyState } from '../../ui/EmptyState';
import { SURFACE_ICONS } from '../../ui/icons';

/**
 * The view of a mount leaf and of a mounted file (0044 section 4.11): `NotePane` in `read` or `edit` mode for Markdown and
 * text, the file pane of 0047 for code, a metadata view with "Reveal in Finder" for other types. Owner: w-editor. Until it is
 * built the pane says what a surface without a view says.
 */
export function MountFileView({ node }: { readonly node: LeafNode; readonly path?: string }) {
  return <EmptyState data-testid="surface-unsupported" icon={SURFACE_ICONS.mount.icon} title={node.title} help="This surface type has no view yet." />;
}
