import type { ReadOnlyReason } from '../../../core/files/types';

export type FileBanner =
  | { readonly kind: 'read_only'; readonly reason: ReadOnlyReason }
  /** The file changed on disk or by an agent while the buffer is dirty: Reload, Keep mine, Compare. */
  | { readonly kind: 'conflict' }
  /** The agent started working in the worktree while the buffer is dirty: Copy, Discard. */
  | { readonly kind: 'agent_working' }
  | { readonly kind: 'notice'; readonly notice: 'hard_link' | 'crlf' | 'no_final_newline' };

export interface FileBannersProps {
  readonly banners: readonly FileBanner[];
  onReload(): void;
  onKeepMine(): void;
  onCompare(): void;
  onCopy(): void;
  onDiscard(): void;
}

/** The banners above the editor of the file pane (0047 section 5.6). Renders nothing until w-files builds it. */
export function FileBanners(_props: FileBannersProps) {
  return null;
}
