import { useId, useRef, type ReactNode } from 'react';
import { Dialog as Primitive } from 'radix-ui';
import { QUICKBAR_TEXT_MAX } from '../../core/quickbar/types';
import { Chip } from '../ui/Chip';
import { DialogRoot } from '../ui/Dialog';
import { Icon } from '../ui/Icon';
import { CONTROL_ICONS, TONE_ICONS } from '../ui/icons';
import type { QuickbarState } from './quickbarModel';
import './quickbar.css';

export interface QuickBarProps {
  readonly state: QuickbarState;
  /** Whether Enter asks Claude Haiku for text that no rule answers. */
  readonly modelHelp: boolean;
  readonly onType: (text: string) => void;
  readonly onEnter: (event: { readonly repeat: boolean }) => void;
  readonly onClose: () => void;
  readonly onCloseAutoFocus: (event: Event) => void;
}

const HINT_MODEL = 'Paste a pull request link or a Jira key, type a command name, or say what to do. Enter asks Claude Haiku.';
const HINT_LOCAL = 'Pull request links, Jira keys and command names only.';

function Status({ state, modelHelp }: { readonly state: QuickbarState; readonly modelHelp: boolean }): ReactNode {
  const { phase, proposal, failure } = state;
  if (phase === 'resolving') {
    return (
      <>
        <Icon icon={CONTROL_ICONS.loading} size="sm" spin />
        <span>Asking Claude Haiku…</span>
      </>
    );
  }
  if ((phase === 'preview' || phase === 'running') && proposal !== undefined) {
    return (
      <>
        {phase === 'running' ? <Icon icon={CONTROL_ICONS.loading} size="sm" spin /> : null}
        <span data-testid="quickbar-preview">{proposal.preview}</span>
        <Chip label={proposal.origin === 'local' ? 'Local' : 'Haiku'} data-testid="quickbar-origin" />
        {proposal.reason === undefined ? null : <span className="quickbar-reason">{proposal.reason}</span>}
      </>
    );
  }
  if (phase === 'error' && failure !== undefined) {
    return (
      <>
        <Icon icon={TONE_ICONS.danger.icon} size="sm" />
        <span data-testid="quickbar-error">{failure.message}</span>
        {failure.reason === undefined ? null : <span className="quickbar-reason">{failure.reason}</span>}
      </>
    );
  }
  return <span>{modelHelp ? HINT_MODEL : HINT_LOCAL}</span>;
}

/**
 * The bar of 0053 as a modal Radix dialog at the top centre: one field and one status line. Everything shown comes from the
 * state as text children; the model's reason and the typed text are never markup.
 */
export function QuickBar({ state, modelHelp, onType, onEnter, onClose, onCloseAutoFocus }: QuickBarProps) {
  const field = useRef<HTMLInputElement>(null);
  const statusId = useId();
  const busy = state.phase === 'resolving' || state.phase === 'running';
  return (
    <DialogRoot open={state.open} onOpenChange={(open) => (open ? undefined : onClose())}>
      <Primitive.Content
        className="quickbar"
        aria-label="Quick command bar"
        aria-modal="true"
        data-testid="quickbar"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          field.current?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <input
          ref={field}
          className="ui-input quickbar-input"
          aria-label="Command"
          aria-describedby={statusId}
          data-testid="quickbar-input"
          autoComplete="off"
          spellCheck={false}
          maxLength={QUICKBAR_TEXT_MAX}
          readOnly={state.phase === 'running'}
          value={state.text}
          onChange={(event) => onType(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter({ repeat: event.repeat });
          }}
        />
        <div id={statusId} className="quickbar-status" role="status" aria-live="polite" aria-busy={busy || undefined} data-phase={state.phase} data-testid="quickbar-status">
          <Status state={state} modelHelp={modelHelp} />
        </div>
      </Primitive.Content>
    </DialogRoot>
  );
}
