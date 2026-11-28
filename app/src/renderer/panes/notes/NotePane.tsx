import { EmptyState } from '../../ui/EmptyState';
import { SURFACE_ICONS } from '../../ui/icons';
import type { NotePaneProps } from './types';

/**
 * The pane of a note leaf (0044 section 4.11): toolbar, editor, rendered view, banners and the merge view. Owner: w-editor.
 * Until it is built the pane says what a surface without a view says.
 */
export function NotePane({ node }: NotePaneProps) {
  return <EmptyState data-testid="surface-unsupported" icon={SURFACE_ICONS.note.icon} title={node.title} help="This surface type has no view yet." />;
}
