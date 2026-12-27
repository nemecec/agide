import type { NodeId } from '../tree/types';

/** Events of UI commands that change no stored state. The renderer reacts to them. */
export type UiEvent = {
  readonly type: 'ui.focus_node';
  readonly nodeId: NodeId;
  /** The pane shows and does not take the keyboard. */
  readonly keepKeyboard?: true;
  /** The user asked for the node: its surface comes forward. */
  readonly userRequested?: boolean;
};
