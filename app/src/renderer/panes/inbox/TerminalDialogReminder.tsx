import type { CSSProperties } from 'react';
import { TERMINAL_DIALOG_ORIGIN } from '../../../core/inbox/InboxNotifier';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { api } from '../../api';
import { openSurface } from '../openSurface';
import { Button } from '../../ui/Button';
import { Hint } from '../../ui/Hint';

const STYLE = {
  body: { display: 'flex', flexWrap: 'wrap', gap: 'var(--agide-space-2)', alignItems: 'center', flexBasis: '100%' },
} satisfies Record<string, CSSProperties>;

/**
 * The card of the reminder that a permission dialog waits in its terminal (0043 section 4.2): "Open terminal" brings
 * the session to the front, where the dialog is answered. The item closes by itself when the session goes on.
 */
export function TerminalDialogReminder({ item }: { readonly item: ItemRow }) {
  if (item.origin !== TERMINAL_DIALOG_ORIGIN || item.state === 'done') return null;
  const { linkNodeId } = item;
  return (
    <div style={STYLE.body} data-testid="terminal-dialog">
      {linkNodeId !== undefined && (
        <Button variant="primary" onClick={() => void openSurface(linkNodeId)} data-testid="terminal-dialog-open">
          Open terminal
        </Button>
      )}
      <Button variant="quiet" onClick={() => void api().invoke('inbox_resolve', { itemId: item.id, resolution: 'dismissed' })} data-testid="terminal-dialog-done">
        Done
      </Button>
      <Hint>Closes when the session goes on</Hint>
    </div>
  );
}
