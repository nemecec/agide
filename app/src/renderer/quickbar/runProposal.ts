import type { SetupOpenResult, StepId } from '../../core/setup/types';
import { applySetupStatus } from '../panes/setup/setupStore';
import { showSurface } from '../layout/showSurface';
import type { QuickbarProposal } from '../../core/quickbar/types';
import type { RendererApi } from '../../shared/ipc';
import type { DialogRequest } from '../dialogs/dialogStore';

export interface RunDeps {
  readonly api: () => RendererApi;
  readonly openDialog: (request: DialogRequest) => void;
}

/** `undefined` when the action ran; else the one-line message the bar shows. */
export type RunFailure = string | undefined;

const REFUSED_TASK = 'A task starts only from the New task dialog.';
const ASK_COMMAND = 'assistant_ask';
const REFUSED_ASK = 'The bar types to the assistant only what you wrote after a >.';
const UNCLEAR_ASK = "The app did not say whether it sent the text. Look at the assistant's terminal.";

function askFailure(value: unknown): RunFailure {
  const answer = typeof value === 'object' && value !== null ? (value as { sent?: unknown; reason?: unknown }) : {};
  if (answer.sent === true) return undefined;
  return answer.sent === false && typeof answer.reason === 'string' && answer.reason !== '' ? answer.reason : UNCLEAR_ASK;
}

const UNREACHABLE = 'The command could not be run.';

/**
 * Runs a proposal the way a click in the app runs its command (0053 section 7): a dialog action opens the dialog the command's
 * menu entry opens, and an invoke action calls the command as the UI caller. The New task dialog is the only way to start a
 * task, so an invoke action that names `task_start` is refused. Assistant invokes require the local assistant rule.
 */
export async function runProposal(proposal: QuickbarProposal, deps: RunDeps): Promise<RunFailure> {
  const { action } = proposal;
  if (action.kind === 'dialog') {
    deps.openDialog(action.dialog);
    return undefined;
  }
  if (action.commandId === 'task_start') return REFUSED_TASK;
  if (action.commandId === ASK_COMMAND && !(proposal.origin === 'local' && proposal.rule === 'assistant')) return REFUSED_ASK;
  try {
    const result = await deps.api().invoke(action.commandId, action.input);
    if (!result.ok) return result.error.message;
    if (action.commandId === ASK_COMMAND) return askFailure(result.value);
    if (action.commandId !== 'setup_open') return undefined;
    const { status, focusedNodeId } = result.value as SetupOpenResult;
    applySetupStatus(status);
    if (!status.needed) return 'This profile uses the sign-ins of your environment, so it has no setup steps.';
    if (focusedNodeId !== undefined) {
      showSurface();
      return undefined;
    }
    const step = (action.input as { step?: StepId }).step;
    const leafId = status.steps.find(candidate => candidate.id === step)?.leafId;
    if (leafId === undefined) return step === undefined ? 'Every setup step of this profile is done.' : 'This profile has no such setup step.';
    const focused = await deps.api().invoke('ui_focus_node', { nodeId: leafId });
    if (!focused.ok) return focused.error.message;
    showSurface();
    return undefined;
  } catch {
    return UNREACHABLE;
  }
}
