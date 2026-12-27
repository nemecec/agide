import { useState, type FormEvent } from 'react';
import type { SetupSetSshInput, StepStatus } from '../../../core/setup/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { AGENT_ACCESS_NOTE, SSH_DEFAULT_KEYS_NOTE } from './setupModel';
import { refreshSetup } from './setupStore';

/** The statements about agents and plain ssh that hold whether or not a key is set. */
function StandingNotes() {
  return (
    <>
      <Hint data-testid="setup-agent-access-note">{AGENT_ACCESS_NOTE}</Hint>
      <Hint data-testid="setup-ssh-default-keys-note">{SSH_DEFAULT_KEYS_NOTE}</Hint>
    </>
  );
}

/** The ssh agent socket and the public key file of the profile. With no key git uses HTTPS. */
export function SshStep({ step }: { readonly step: StepStatus }) {
  const [agentSocket, setAgentSocket] = useState('');
  const [publicKeyFile, setPublicKeyFile] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  if (step.state === 'done' && !editing)
    return (
      <>
        <Notice tone="success">An ssh key is configured. The agent must be running and hold this key.</Notice>
        <Button onClick={() => setEditing(true)}>Change</Button>
        <StandingNotes />
      </>
    );

  const incomplete = agentSocket.trim() === '' || publicKeyFile.trim() === '';
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (incomplete || busy) return;
    setBusy(true);
    setProblem(undefined);
    const input: SetupSetSshInput = { agentSocket: agentSocket.trim(), publicKeyFile: publicKeyFile.trim() };
    const result = await api().invoke('setup_set_ssh', input);
    setBusy(false);
    if (!result.ok) return setProblem(result.error.message);
    setEditing(false);
    void refreshSetup();
  };

  return (
    <form className="setup-form" onSubmit={(event) => void save(event)} data-testid="setup-ssh-form">
      <Hint>Without a key, git uses HTTPS. Both paths are absolute.</Hint>
      <TextField label="Agent socket" mono help="The socket file of your ssh agent, the value of SSH_AUTH_SOCK." value={agentSocket} onChange={(event) => setAgentSocket(event.target.value)} />
      <TextField label="Public key file" mono help="The file of the key, which ends in .pub." value={publicKeyFile} onChange={(event) => setPublicKeyFile(event.target.value)} />
      <div className="setup-actions">
        <Button type="submit" variant="primary" data-testid="setup-ssh-save" loading={busy} disabled={incomplete || busy} focusableWhenDisabled>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        {incomplete ? <Hint>Enter both paths to save.</Hint> : null}
      </div>
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
      <StandingNotes />
    </form>
  );
}
