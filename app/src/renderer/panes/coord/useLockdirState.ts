import { useEffect, useState } from 'react';
import type { LockdirState } from '../../../core/coord/lockdir/lockdirState';
import { api } from '../../api';
import { coordCall } from './coordCommands';
import { readLockdirState } from './lockdirModel';

/**
 * The state of the machine-wide locks: read once with `coord_lockdir_state`, since a failed open at start happens before the window
 * listens, then kept current by `coord.lockdir_changed`. It is undefined until a state has been read. An answer or an event that is
 * not a state leaves the state as it is, and an event that arrives before the first answer wins over that answer.
 */
export function useLockdirState(): LockdirState | undefined {
  const [state, setState] = useState<LockdirState | undefined>(undefined);
  useEffect(() => {
    let followed = false;
    void coordCall('coord_lockdir_state').then((outcome) => {
      if (followed || !outcome.ok) return;
      const read = readLockdirState(outcome.value);
      if (read !== undefined) setState(read);
    });
    const off = api().subscribe((event) => {
      if (event.type !== 'coord.lockdir_changed') return;
      const { type: _type, ...fields } = event;
      const read = readLockdirState(fields);
      if (read === undefined) return;
      followed = true;
      setState(read);
    });
    return off;
  }, []);
  return state;
}
