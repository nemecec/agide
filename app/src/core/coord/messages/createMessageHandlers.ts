import { NOT_BUILT_MESSAGE_HANDLERS, type MessageCommandHandlers } from '../commands';
import type { CoordSettings } from '../settings';
import type { MessageService } from '../types';

/** What the message handlers use. */
export interface MessageHandlerDeps {
  readonly messages: MessageService;
  readonly settings: () => CoordSettings;
}

/**
 * The handlers of the message commands (0050 section 5.8). Owner: w-messages, which owns this file; the module of w-leases calls
 * it. The contracts step left the seam: every handler answers `not_built` until w-messages fills them. `message_read` answers
 * the text of `renderMessageRead`.
 */
export function createMessageHandlers(_deps: MessageHandlerDeps): MessageCommandHandlers {
  return NOT_BUILT_MESSAGE_HANDLERS;
}
