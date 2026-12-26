/** The quick command bar (0053): limits, the proposal the bar shows, the answers of a resolve, the setting and the events. */

export const QUICKBAR_TEXT_MAX = 500;
/** Field and resolve limit; other text keeps QUICKBAR_TEXT_MAX. */
export const QUICKBAR_INPUT_MAX = 4_000;
export const QUICKBAR_TIMEOUT_MS = 20_000;
export const QUICKBAR_OUTPUT_MAX_BYTES = 64 * 1024;
export const QUICKBAR_RESULT_MAX_CHARS = 4_096;
/** The length of the model's reason the bar shows; the answer schema accepts up to 200. */
export const QUICKBAR_REASON_MAX_CHARS = 120;
/** The length of a value the preview shows, and the longest title the bar proposes; the commands accept 120. */
export const QUICKBAR_TITLE_MAX = 60;
export const FOCUSED_PAGE = '@focused-page';

export type QuickbarMode = 'local' | 'full';

export type QuickbarDialog =
  | { readonly kind: 'new-task'; readonly parentFolderId: string | null; readonly source?: string }
  | { readonly kind: 'new-session'; readonly folderId: string }
  | { readonly kind: 'new-swarm'; readonly parentFolderId: string | null };

export type QuickbarAction =
  | { readonly kind: 'invoke'; readonly commandId: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly kind: 'dialog'; readonly dialog: QuickbarDialog };

export type QuickbarRule = 'pull-request' | 'jira' | 'command-title' | 'command-id' | 'assistant';

export interface QuickbarProposal {
  /** `qp_` and a UUID. */
  readonly proposalId: string;
  /** An id of `QUICKBAR_ALLOW_LIST`; `assistant_ask` for the rule `assistant`. */
  readonly commandId: string;
  readonly origin: 'local' | 'model';
  /** For origin `local`. */
  readonly rule?: QuickbarRule;
  /** App text from the entry's template; the values in it are cleaned. */
  readonly preview: string;
  /** For origin `model`: the model's reason, cleaned, plain text. */
  readonly reason?: string;
  readonly action: QuickbarAction;
}

export type QuickbarErrorCode =
  | 'empty'
  | 'too_long'
  | 'needs_input'
  | 'not_allowed'
  | 'needs_folder'
  | 'needs_node'
  | 'no_focused_source'
  | 'model_off'
  | 'looks_secret'
  | 'no_cli'
  | 'not_signed_in'
  | 'timeout'
  | 'cancelled'
  | 'bad_output'
  | 'no_match'
  | 'unknown_command'
  | 'invalid_input'
  | 'failed';

export type QuickbarResolveResult =
  | { readonly status: 'proposal'; readonly requestId: string; readonly proposal: QuickbarProposal }
  /** Local mode only: no rule matched and nothing is sent. */
  | { readonly status: 'none'; readonly requestId: string }
  /** `message` is always app text; `reason` is the model's reason after `summaryTextOf`. */
  | { readonly status: 'error'; readonly requestId: string; readonly code: QuickbarErrorCode; readonly message: string; readonly reason?: string };

export interface QuickbarSettings {
  /** Free text goes to Claude Haiku on Enter. True when quickbar.json is missing; false when it cannot be read. */
  readonly modelHelp: boolean;
}

export type QuickbarEvent =
  /** `leafId`: the browser tab that had the keyboard when the bar opened. */
  | { readonly type: 'quickbar.open'; readonly leafId?: string }
  | { readonly type: 'quickbar.settings_changed' };
