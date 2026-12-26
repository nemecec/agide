import type { LeafNode } from '../../../core/tree/types';
import { EmptyState } from '../../ui/EmptyState';
import { SURFACE_ICONS } from '../../ui/icons';
import { CopyStep } from './CopyStep';
import { GitStep } from './GitStep';
import { GithubStep } from './GithubStep';
import { LoginStep } from './LoginStep';
import { findStep, isStepId } from './setupModel';
import { useSetupStatus } from './setupStore';
import { SshStep } from './SshStep';
import { StepFrame } from './StepFrame';

/** The surface of a setup leaf: the node's `surfaceId` is the step id. The status is read once for the window and kept current by `setup.changed`. */
export function SetupStepView({ node }: { readonly node: LeafNode }) {
  const status = useSetupStatus();
  const step = isStepId(node.surfaceId) ? findStep(status?.steps, node.surfaceId) : undefined;
  if (status === undefined)
    return (
      <p className="setup-loading" role="status" data-testid="setup-loading">
        Loading…
      </p>
    );
  if (step === undefined) return <EmptyState data-testid="setup-unknown-step" icon={SURFACE_ICONS.note.icon} title={node.title} help="Not needed for this profile." />;
  return (
    <main className="setup-view" data-testid="setup-view" aria-label={step.title}>
      <StepFrame step={step}>
        {step.id === 'login' ? <LoginStep step={step} folderId={status.folderId} /> : null}
        {step.id === 'git' ? <GitStep step={step} /> : null}
        {step.id === 'copy' ? <CopyStep step={step} /> : null}
        {step.id === 'github' ? <GithubStep step={step} /> : null}
        {step.id === 'ssh' ? <SshStep step={step} /> : null}
      </StepFrame>
    </main>
  );
}
