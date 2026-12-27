import { expect, it, vi } from 'vitest';
const showErrorBox = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showErrorBox } }));
import { startFailure, profileStartFailure } from './startFailure';
it('shows the startup file and original reason, with no dialog for hidden runs', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cause = new Error('database or disk is full');
    startFailure(cause, '/profile/data/app.db', true);
    expect(showErrorBox, 'user receives the file and cause').toHaveBeenCalledWith('Could not start Agide', '/profile/data/app.db\ndatabase or disk is full');
    expect(log, 'log retains the Error and stack').toHaveBeenCalledWith('/profile/data/app.db', cause);
    startFailure(new Error('hidden failure'), '/profile/data/app.db', false);
    expect(showErrorBox, 'hidden startup does not block on a dialog').toHaveBeenCalledOnce();
  } finally { log.mockRestore(); }
});

it('shows the reason of the start and each failure of the disposal after it', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  showErrorBox.mockClear();
  try {
    startFailure(new AggregateError([new Error('no window'), new Error('the timer runs on')], 'both failed'), '/profile/data', true);
    expect(showErrorBox, 'the user reads why the start failed').toHaveBeenCalledWith('Could not start Agide', '/profile/data\nno window\nthe timer runs on');
  } finally { log.mockRestore(); }
});

it('notifies the running profile without a blocking error box', () => {
  showErrorBox.mockClear();
  const notify = vi.fn();
  profileStartFailure(new Error('spawn failed'), 'Work', { notify });
  expect(notify, 'notice names the requested profile').toHaveBeenCalledWith({ title: 'Could not start the profile Work', body: 'spawn failed' });
  expect(showErrorBox, 'caller keeps processing events').not.toHaveBeenCalled();
});
