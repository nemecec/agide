import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_MOUNT, SURFACE_NOTE, SURFACE_PROFILE_SETUP } from '../../../core/surfaces/types';
import { MountDecorations } from '../mounts/MountDecorations';
import { NoteDecorations } from '../notes/NoteDecorations';
import { SetupDecorations } from '../setup/SetupDecorations';
import { BrowserTabDecorations } from './BrowserTabDecorations';
import { LeaseChip } from './LeaseChip';
import { SessionLabelChips } from './SessionLabelChips';
import { SessionDecorations } from './SessionDecorations';
import { SessionNoteLinks } from './SessionNoteLinks';
import { SessionSummaryMark } from './SessionSummaryMark';
import { SwarmAgentDecorations } from './SwarmDecorations';

/** Extra marks after a leaf's title, by surface type. Each component belongs to the builder of its surface. */
export function LeafDecorations({ nodeId, surfaceType, surfaceId }: { readonly nodeId: string; readonly surfaceType: string; readonly surfaceId: string }) {
  if (surfaceType === SURFACE_CLAUDE_SESSION) {
    return (
      <>
        <SwarmAgentDecorations sessionId={surfaceId} />
        <SessionLabelChips sessionId={surfaceId} />
        <SessionDecorations sessionId={surfaceId} />
        <SessionNoteLinks leafId={nodeId} />
        <SessionSummaryMark sessionId={surfaceId} />
        <LeaseChip sessionId={surfaceId} />
      </>
    );
  }
  if (surfaceType === SURFACE_BROWSER_TAB) return <BrowserTabDecorations surfaceId={surfaceId} />;
  if (surfaceType === SURFACE_NOTE) return <NoteDecorations surfaceId={surfaceId} />;
  if (surfaceType === SURFACE_MOUNT) return <MountDecorations surfaceId={surfaceId} />;
  if (surfaceType === SURFACE_PROFILE_SETUP) return <SetupDecorations surfaceId={surfaceId} />;
  return null;
}
