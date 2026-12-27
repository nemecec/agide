import type { ContextStore } from '../../core/context/index';
import type { AppEvent } from '../../core/events/index';
import type { EventBus } from '../../core/events/EventBus';
import type { WindowId } from '../../core/blocks/context';

export const watchFocusContext = (events: EventBus<AppEvent>, context: ContextStore, windowId: WindowId): (() => void) =>
  events.on('ui.focus_node', (event) => context.set(windowId, 'node.current', event.nodeId));
