import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { api } from '../api';
import { Button, TextField } from '../ui/index';

/** Name and colour of a new profile, in the popover of the rail's plus tile. The creating process makes the profile and starts it. */
export function NewProfileForm({ palette, onDone }: { palette: readonly string[]; onDone: () => void }) {
  const [name, setName] = useState('');
  const [colour, setColour] = useState<string | undefined>(palette[0]);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (pending.current || colour === undefined || name.trim() === '') return;
    pending.current = true;
    setBusy(true);
    void api()
      .invoke('profile_create', { name, colour })
      .catch((failure: unknown) => ({ ok: false as const, error: { message: failure instanceof Error ? failure.message : String(failure) } }))
      .then((result) => {
        if (!live.current) return;
        pending.current = false;
        setBusy(false);
        if (result.ok) onDone();
        else setProblem(result.error.message);
      });
  };

  return (
    <form className="profile-form" data-testid="profile-form" onSubmit={submit}>
      <TextField label="Name" data-testid="profile-name" value={name} maxLength={40} autoFocus error={problem} onChange={(event) => setName(event.target.value)} />
      <div className="profile-colours" role="radiogroup" aria-label="Colour">
        {palette.map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={value === colour}
            aria-label={value}
            className="profile-colour"
            style={{ '--profile-swatch': value } as CSSProperties}
            onClick={() => setColour(value)}
          />
        ))}
      </div>
      <div className="profile-form-actions">
        <Button type="button" variant="quiet" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy} disabled={name.trim() === '' || colour === undefined}>
          Create
        </Button>
      </div>
    </form>
  );
}
