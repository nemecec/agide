import { checkClaudeLogin, type RunStatus } from '../profile/claudeLogin';
import { hostTools } from '../isolation/hostTools';
import type { CheckResult } from './types';

/** The two tool checks as the service runs them. Tests pass fakes; the real ones start the tools through the host tool module. */
export interface SetupRunners {
  /** `claude auth status` with the profile's environment. */
  claude(env: Record<string, string>): Promise<CheckResult>;
  /** `gh auth status` with the profile's environment. */
  gh(env: Record<string, string>): Promise<CheckResult>;
}

const GH_TIMEOUT_MS = 20_000;

const ghExitCode = (env: Record<string, string>): Promise<{ exitCode: number; missing: boolean }> =>
  new Promise((resolve) => {
    hostTools().execFile('gh', ['auth', 'status'], { env, timeout: GH_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (error) => {
      if (error === null) return resolve({ exitCode: 0, missing: false });
      const code = (error as { code?: unknown }).code;
      resolve(typeof code === 'number' && code !== 126 && code !== 127 && !error.killed && !error.signal ? { exitCode: code, missing: false } : { exitCode: 1, missing: true });
    });
  });

const claudeStatus: RunStatus = (binary, args, env) => new Promise((resolve, reject) => {
  hostTools().execFile(binary, args, { env, timeout: 15_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    if (error === null) return resolve({ exitCode: 0, stdout: String(stdout) });
    const code = (error as { code?: unknown }).code;
    if (typeof code !== 'number' || code === 126 || code === 127 || error.killed || error.signal) return reject(new Error('The Claude tool could not complete its sign-in check. Check that it is installed and try Check again.'));
    resolve({ exitCode: code, stdout: String(stdout) });
  });
});

/** A runner for the real `claude` binary at `binary` and the real `gh`. */
export function hostRunners(binary: () => string): SetupRunners {
  return {
    claude: async (env) => {
      try {
        const login = await checkClaudeLogin(binary(), env, claudeStatus);
        return { ok: login.signedIn, ...(login.authMethod === undefined ? {} : { detail: `Signed in with ${login.authMethod}.` }) };
      } catch {
        return { detail: 'The Claude tool could not complete its sign-in check. Check that it is installed and try Check again.' };
      }
    },
    gh: async (env) => {
      const { exitCode, missing } = await ghExitCode(env);
      if (exitCode === 0) return { ok: true };
      return missing ? { detail: 'The gh tool could not complete its sign-in check. Check that it is installed and try Check again.' } : { ok: false };
    },
  };
}
