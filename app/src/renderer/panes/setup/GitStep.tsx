import { useState, type FormEvent } from 'react';
import type { StepStatus } from '../../../core/setup/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { refreshSetup } from './setupStore';

/** The git identity of the profile's commits. Enter in a field saves once both are filled. */
export function GitStep({ step }: { readonly step: StepStatus }) {
  const [userName, setUserName] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  if (step.state === 'done' && !editing) return <><Notice tone="success">The git identity is set. The commits of this profile carry it.</Notice><Button onClick={() => setEditing(true)}>Change</Button></>;

  const incomplete = userName.trim() === '' || userEmail.trim() === '';
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (incomplete || busy) return;
    setBusy(true);
    setProblem(undefined);
    const result = await api().invoke('profile_set_git', { userName, userEmail });
    setBusy(false);
    if (!result.ok) return setProblem(result.error.message);
    // Saving a setting raises no setup event, so the status is read again: it resolves the reminder.
    setEditing(false);
    void refreshSetup();
  };

  return (
    <form className="setup-form" onSubmit={(event) => void save(event)} data-testid="setup-git-form">
      <TextField label="Name" autoComplete="name" value={userName} onChange={(event) => setUserName(event.target.value)} />
      <TextField label="E-mail" type="email" autoComplete="email" value={userEmail} onChange={(event) => setUserEmail(event.target.value)} />
      <div className="setup-actions">
        <Button type="submit" variant="primary" data-testid="setup-git-save" loading={busy} disabled={incomplete || busy} focusableWhenDisabled>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        {incomplete ? <Hint>Enter a name and an e-mail to save.</Hint> : null}
      </div>
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
    </form>
  );
}
