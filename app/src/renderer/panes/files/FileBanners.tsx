import type { ReadOnlyReason } from '../../../core/files/types';
import { MIXED_LINE_ENDINGS_TEXT } from '../../editor/modelText';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';

/** Why the editor takes no edits: a reason of the file service, or line ends that the editor would change. */
export type EditorReadOnlyReason = ReadOnlyReason | 'mixed_line_endings';

export type FileBanner =
  | { readonly kind: 'read_only'; readonly reason: EditorReadOnlyReason }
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

const READ_ONLY_TEXT: Readonly<Record<EditorReadOnlyReason, string>> = {
  mount_read_only: 'This mount is read-only.',
  agent_working: 'The agent is working in this worktree. You can save after it stops.',
  hard_link: 'This file has more than one hard link, so it is read-only here.',
  too_large_to_edit: 'This file is too large to edit here.',
  root_missing: 'The folder is gone.',
  mixed_line_endings: MIXED_LINE_ENDINGS_TEXT,
};

const NOTICE_TEXT = {
  hard_link: 'This file has more than one hard link.',
  crlf: 'The file uses Windows line endings (CRLF).',
  no_final_newline: 'The file has no newline at the end.',
} as const;

/** The banners above the editor of the file pane (0047 section 5.6). */
export function FileBanners({ banners, onReload, onKeepMine, onCompare, onCopy, onDiscard }: FileBannersProps) {
  return (
    <div className="file-banners" data-testid="file-banners">
      {banners.map((banner) => {
        const key = banner.kind === 'notice' ? `notice-${banner.notice}` : banner.kind;
        switch (banner.kind) {
          case 'read_only':
            return <Banner key={key} data-testid="file-banner" data-kind="read_only" data-reason={banner.reason} tone="info" message={READ_ONLY_TEXT[banner.reason]} />;
          case 'conflict':
            return (
              <Banner
                key={key}
                data-testid="file-banner"
                data-kind="conflict"
                tone="warning"
                message="This file changed on disk while you were editing it."
                actions={
                  <>
                    <Button size="sm" onClick={onReload}>
                      Reload
                    </Button>
                    <Button size="sm" onClick={onKeepMine}>
                      Keep mine
                    </Button>
                    <Button size="sm" onClick={onCompare}>
                      Compare
                    </Button>
                  </>
                }
              />
            );
          case 'agent_working':
            return (
              <Banner
                key={key}
                data-testid="file-banner"
                data-kind="agent_working"
                tone="warning"
                message="The agent is working in this worktree. Your changes stay in this editor; save them after it stops."
                actions={
                  <>
                    <Button size="sm" onClick={onCopy}>
                      Copy
                    </Button>
                    <Button size="sm" variant="danger" onClick={onDiscard}>
                      Discard
                    </Button>
                  </>
                }
              />
            );
          case 'notice':
            return <Banner key={key} data-testid="file-banner" data-kind="notice" data-notice={banner.notice} tone="info" message={NOTICE_TEXT[banner.notice]} />;
        }
      })}
    </div>
  );
}
