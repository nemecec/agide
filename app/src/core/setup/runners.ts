import { checkClaudeLogin } from '../profile/claudeLogin';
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
      resolve(typeof code === 'number' ? { exitCode: code, missing: false } : { exitCode: 1, missing: true });
    });
  });

/** A runner for the real `claude` binary at `binary` and the real `gh`. */
export function hostRunners(binary: () => string): SetupRunners {
  return {
    claude: async (env) => {
      const login = await checkClaudeLogin(binary(), env);
      return { ok: login.signedIn, ...(login.authMethod === undefined ? {} : { detail: `Signed in with ${login.authMethod}.` }) };
    },
    gh: async (env) => {
      const { exitCode, missing } = await ghExitCode(env);
      if (exitCode === 0) return { ok: true };
      return missing ? { ok: false, detail: 'The gh tool was not found on this computer.' } : { ok: false };
    },
  };
}
