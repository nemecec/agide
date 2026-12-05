import type { BrowserToolName } from '../toolSchemas';

/**
 * The credential gate: one decision per call from two facts that main computes before the call and before
 * each item of `browser_batch`. The state ends by itself, because the facts are read per call.
 */

export interface CredentialFacts {
  /** A sensitive field of the document, its open shadow roots or readable frames holds a non-empty value. */
  readonly sensitiveValue: boolean;
  /** Frames of the tab whose origin is `chrome-extension:`, from the main process's frame tree. */
  readonly extensionFrames: number;
}

export type GateVerdict =
  | { readonly verdict: 'pass' }
  /** The always-ask category "entering sensitive information": every call, no session grant. */
  | { readonly verdict: 'ask' }
  | { readonly verdict: 'refuse'; readonly message: string };

export type GatedTool = BrowserToolName | 'surfaces_observe' | 'window_capture' | 'surface_highlight' | 'browser_open_in_chrome';

export const CREDENTIAL_MESSAGES = {
  credential: 'This tab holds a password or another sensitive value. Agents cannot read its text, run scripts or take screenshots until the form is sent or cleared; ask the user.',
  frame: "An extension's window is open in this tab, such as a password manager's menu or bar. Agents cannot read or act in this tab until the user closes it.",
} as const;

/**
 * `open`: passes in every state (`read_page` and `find` return values blanked and do not reach cross-origin frames).
 * `content`: refused while a credential or a frame is there. `acting`: asked while a credential is there, refused while a
 * frame is shown. `computer` and `surfaces_observe` decide by action and kind.
 */
export const GATE_TABLE: Readonly<Record<GatedTool, 'open' | 'content' | 'acting' | 'computer' | 'surfaces_observe'>> = {
  tabs_context_mcp: 'open',
  tabs_create_mcp: 'open',
  tabs_close_mcp: 'open',
  navigate: 'open',
  read_network_requests: 'open',
  surface_highlight: 'open',
  browser_open_in_chrome: 'open',
  read_page: 'open',
  find: 'open',
  browser_batch: 'open',
  resize_window: 'open',
  get_page_text: 'content',
  javascript_tool: 'content',
  read_console_messages: 'content',
  gif_creator: 'content',
  window_capture: 'content',
  form_input: 'acting',
  file_upload: 'acting',
  upload_image: 'acting',
  computer: 'computer',
  surfaces_observe: 'surfaces_observe',
};

const PASSIVE_COMPUTER_ACTIONS: readonly string[] = ['hover', 'scroll', 'scroll_to', 'wait'];
const READING_COMPUTER_ACTIONS: readonly string[] = ['screenshot', 'zoom'];

type Kind = 'open' | 'content' | 'acting';

function kindOf(call: { readonly tool: GatedTool; readonly action?: string; readonly kind?: 'summary' | 'text' | 'tree' | 'screenshot' }): Kind {
  const entry = GATE_TABLE[call.tool];
  if (entry === undefined) return 'content';
  if (entry === 'computer') {
    if (call.action !== undefined && PASSIVE_COMPUTER_ACTIONS.includes(call.action)) return 'open';
    return call.action !== undefined && READING_COMPUTER_ACTIONS.includes(call.action) ? 'content' : 'acting';
  }
  if (entry === 'surfaces_observe') return call.kind === 'summary' || call.kind === 'tree' ? 'open' : 'content';
  return entry;
}

/** The verdict for one call given the facts of its tab. A tool that the table does not know is treated as one that reads. */
export function gateFor(
  call: { readonly tool: GatedTool; readonly action?: string; readonly kind?: 'summary' | 'text' | 'tree' | 'screenshot' },
  facts: CredentialFacts,
): GateVerdict {
  const kind = kindOf(call);
  if (kind === 'open') return { verdict: 'pass' };
  if (facts.extensionFrames > 0) return { verdict: 'refuse', message: CREDENTIAL_MESSAGES.frame };
  if (!facts.sensitiveValue) return { verdict: 'pass' };
  return kind === 'acting' ? { verdict: 'ask' } : { verdict: 'refuse', message: CREDENTIAL_MESSAGES.credential };
}
