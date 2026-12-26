/**
 * The whole environment of a summary run (0043 section 4.7). It is built from an allow list and not copied from the
 * app: no token, key or provider variable the app was started with reaches the process, and the CLI variables a parent
 * Claude Code session injects (`CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_JOB_DIR`, `CLAUDE_PID`, `CLAUDE_AGENTS_*`, `CLAUDE_EFFORT`,
 * `AI_AGENT`) are not on it. `CLAUDE_CONFIG_DIR` selects the profile's login and is set only for a profile with a directory
 * of its own. The PATH is the trusted one that `HostTools` sets at the start.
 */
const ALLOWED = [
  /^(HOME|USER|LOGNAME|TMPDIR|TZ|LANGUAGE|__CF_USER_TEXT_ENCODING)$/,
  /^(LANG|LC_[A-Z]+)$/,
  /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)$/,
  /^(NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/,
];

/** The input of these runs is text of a transcript or of a paste: an `@` mention in it must stay text and never read a file. */
export const NO_MENTIONS = { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' };

export function summaryEnv(base: NodeJS.ProcessEnv, claudeConfigDir: string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && ALLOWED.some((pattern) => pattern.test(key))) env[key] = value;
  }
  if (claudeConfigDir !== undefined) env['CLAUDE_CONFIG_DIR'] = claudeConfigDir;
  return { ...env, ...NO_MENTIONS };
}
