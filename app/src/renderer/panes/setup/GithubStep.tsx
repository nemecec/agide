import { useEffect, useState } from 'react';
import type { GithubLoginProgress, SetupGithubInfo, StepStatus } from '../../../core/setup/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { Hint } from '../../ui/Hint';
import { ACTION_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { CopyButton } from './CopyButton';
import { GITHUB_DEVICE_URL, isGithubDeviceUrl, isStartingWithoutCode, isWaiting } from './githubModel';
import { applyGithubProgress, useGithubProgress } from './setupStore';

/** The page of the sign-in opens in the default browser: the app window hands a web address of `window.open` to it. */
const openGithub = (): void => void window.open(GITHUB_DEVICE_URL, '_blank', 'noopener,noreferrer');

function CancelButton({ busy, onCancel }: { readonly busy: boolean; readonly onCancel: () => void }) {
  return (
    <Button variant="quiet" data-testid="setup-github-cancel" disabled={busy} focusableWhenDisabled onClick={onCancel}>
      Cancel
    </Button>
  );
}

function Waiting({ progress, busy, onCancel }: { readonly progress: GithubLoginProgress & { readonly code: string }; readonly busy: boolean; readonly onCancel: () => void }) {
  const openable = isGithubDeviceUrl(progress.url);
  return (
    <div className="setup-device" data-testid="setup-github-waiting">
      <p className="setup-device-label">Your one-time code</p>
      <div className="setup-device-row">
        <code className="setup-device-code" data-testid="setup-github-code">
          {progress.code}
        </code>
        <CopyButton text={progress.code} what="the code" />
      </div>
      {progress.url === undefined ? null : openable ? (
        <div className="setup-actions">
          <Button variant="primary" icon={ACTION_ICONS['open-in-chrome'].icon} data-testid="setup-github-open" onClick={openGithub}>
            Open GitHub
          </Button>
          <Hint>Enter the code on {GITHUB_DEVICE_URL}. This step turns done by itself.</Hint>
        </div>
      ) : (
        <p className="setup-device-address" data-testid="setup-github-address">
          Address given by gh: <code>{progress.url}</code>
        </p>
      )}
      <div className="setup-actions">
        <CancelButton busy={busy} onCancel={onCancel} />
      </div>
    </div>
  );
}

/**
 * Sign in to GitHub for this profile. With the in-app sign-in the button starts `gh`, the one-time code shows here and the
 * address opens in the browser. The command for the user's own Terminal stays under "Use the Terminal instead".
 */
export function GithubStep({ step }: { readonly step: StepStatus }) {
  const progress = useGithubProgress();
  const [info, setInfo] = useState<SetupGithubInfo | undefined>(undefined);
  const [infoProblem, setInfoProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<'start' | 'cancel' | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  useEffect(() => {
    let live = true;
    void api()
      .invoke<SetupGithubInfo>('setup_github_info', {})
      .then((result) => {
        if (!live) return;
        if (result.ok) setInfo(result.value);
        else setInfoProblem(result.error.message);
      });
    return () => {
      live = false;
    };
  }, []);

  if (step.state === 'done') return <Notice tone="success">Signed in to GitHub. Pull requests and pushes in this profile use this sign-in.</Notice>;

  const start = async (): Promise<void> => {
    setBusy('start');
    setProblem(undefined);
    const result = await api().invoke<GithubLoginProgress>('setup_github_login_start', {});
    setBusy(undefined);
    if (result.ok) applyGithubProgress(result.value);
    else setProblem(result.error.message);
  };

  const cancel = async (): Promise<void> => {
    setBusy('cancel');
    const result = await api().invoke('setup_github_login_cancel', {});
    setBusy(undefined);
    if (!result.ok) setProblem(result.error.message);
  };

  const waiting = isWaiting(progress);
  const inApp = info?.inAppLogin === true;
  // gh runs and has no code to show yet: the start button stays, disabled with its busy text, and Cancel ends the child.
  const starting = busy === 'start' || isStartingWithoutCode(progress);
  return (
    <>
      {infoProblem === undefined ? null : <Notice tone="danger">{infoProblem}</Notice>}
      {inApp && !waiting ? (
        <div className="setup-actions">
          <Button variant="primary" data-testid="setup-github-start" loading={starting} disabled={starting} focusableWhenDisabled onClick={() => void start()}>
            {starting ? 'Starting gh…' : progress?.state === 'failed' || progress?.state === 'cancelled' ? 'Try again' : 'Sign in with GitHub'}
          </Button>
          {starting ? <CancelButton busy={busy === 'cancel'} onCancel={() => void cancel()} /> : null}
        </div>
      ) : null}
      {waiting ? <Waiting progress={progress} busy={busy === 'cancel'} onCancel={() => void cancel()} /> : null}
      {progress?.state === 'failed' ? <Notice tone="danger">{progress.message ?? 'The GitHub sign-in failed.'}</Notice> : null}
      {progress?.state === 'cancelled' ? <Hint>The sign-in was cancelled.</Hint> : null}
      {problem === undefined ? null : <Notice tone="danger">{problem}</Notice>}
      {info === undefined ? null : (
        <Disclosure label="Use the Terminal instead" defaultOpen={!inApp} data-testid="setup-github-terminal">
          <div className="setup-terminal">
            <Hint>Run this command in your own Terminal and sign in there. Then use Check again below.</Hint>
            <pre className="setup-command" data-testid="setup-github-command">
              {info.command}
            </pre>
            <div className="setup-actions">
              <CopyButton text={info.command} what="the command" />
            </div>
          </div>
        </Disclosure>
      )}
    </>
  );
}
