import type { SessionService, SessionId } from '../session/types';
import type { NodeId } from '../tree/types';
import { askTextRefusal } from './schemas';
import { NOT_OFFERED_TEXT } from './types';
export type AskResult = { readonly sent: true } | { readonly sent: false; readonly reason: string };
export interface AskDeps {
  readonly offered: boolean;
  readonly current: () => { readonly sessionId: SessionId; readonly leafId?: NodeId } | undefined;
  readonly sessions: Pick<SessionService, 'sendText'>;
  /** The rule for every text that is not typed by the user in the terminal (0043 section 16). */
  readonly typingRefusal: (sessionId: SessionId) => string | undefined;
  readonly focus: (nodeId: NodeId) => void;
}
/** Types the user's line at the assistant's prompt (0054 section 3.1). */
export async function askAssistant(deps: AskDeps, text: string): Promise<AskResult> {
  const refusal = askTextRefusal(text);
  if (refusal !== undefined) return { sent: false, reason: refusal };
  if (!deps.offered) return { sent: false, reason: NOT_OFFERED_TEXT };
  const current = deps.current();
  if (current === undefined) return { sent: false, reason: 'The assistant is off. Turn it on in the settings' };
  const { sessionId, leafId } = current;
  if (leafId !== undefined) deps.focus(leafId);
  const guard = (): string | undefined => deps.current()?.sessionId === sessionId ? deps.typingRefusal(sessionId) : 'The assistant is off';
  try {
    const result = await deps.sessions.sendText(sessionId, text.trim(), guard);
    return result.sent ? { sent: true } : { sent: false, reason: `${result.typed ? 'The text was typed but not submitted' : 'The text was not sent'}: ${result.reason}` };
  } catch {
    return { sent: false, reason: 'The text was not sent: the session of the assistant is not running' };
  }
}
