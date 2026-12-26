import { describe, expect, it } from 'vitest';
import { summaryArgs, summaryPrompt } from './summaryPrompt';
import { summaryEnv } from './summaryEnv';

describe('summaryEnv', () => {
  const base: NodeJS.ProcessEnv = {
    HOME: '/home/u',
    USER: 'u',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    HTTPS_PROXY: 'http://proxy.invalid:3128',
    PATH: '/somewhere/agent/writes',
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_AUTH_TOKEN: 't',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_JOB_DIR: '/j',
    CLAUDE_PID: '9',
    CLAUDE_AGENTS_X: 'x',
    CLAUDE_EFFORT: 'high',
    AI_AGENT: 'a',
    GITHUB_TOKEN: 'g',
    AWS_SECRET_ACCESS_KEY: 's',
    CLAUDE_CONFIG_DIR: '/inherited',
  };

  it('keeps the process basics, the locale and the proxy settings and nothing else', () => {
    expect(summaryEnv(base, undefined), 'only the allow list reaches the run').toEqual({ CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', HOME: '/home/u', USER: 'u', LANG: 'en_US.UTF-8', LC_ALL: 'C', HTTPS_PROXY: 'http://proxy.invalid:3128' });
  });

  it('sets the configuration directory of the profile and drops an inherited one', () => {
    expect(summaryEnv(base, '/profile/claude')['CLAUDE_CONFIG_DIR'], 'the profile directory is set').toBe('/profile/claude');
    expect(summaryEnv(base, undefined)['CLAUDE_CONFIG_DIR'], 'a profile without a directory inherits none').toBeUndefined();
  });

  it('leaves out the variables a parent Claude Code session injects and the credentials', () => {
    const env = summaryEnv(base, undefined);
    for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_JOB_DIR', 'CLAUDE_PID', 'CLAUDE_AGENTS_X', 'CLAUDE_EFFORT', 'AI_AGENT', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'PATH']) {
      expect(env[name], `${name} is not in the environment`).toBeUndefined();
    }
  });
});

describe('summaryArgs', () => {
  it('starts the small model with a small budget, no tools, no hooks, nothing saved and no settings but the user level', () => {
    const args = summaryArgs();
    const at = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
    expect(args[0], 'print mode').toBe('-p');
    expect(at('--model'), 'the small model').toBe('haiku');
    expect(at('--max-budget-usd'), 'a budget of five cents').toBe('0.05');
    expect(at('--setting-sources'), 'user settings only').toBe('user');
    expect(args, 'MCP servers only from the config, which is none').toContain('--strict-mcp-config');
    expect(args, 'the Chrome server is off').toContain('--no-chrome');
    expect(at('--tools'), 'the empty tool list').toBe('');
    expect(args, 'no session file').toContain('--no-session-persistence');
    expect(JSON.parse(at('--settings') ?? ''), 'hooks are off, and messages of other sessions are refused').toEqual({ disableAllHooks: true, crossSessionInbound: 'refuse', env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' } });
    expect(at('--output-format'), 'JSON output').toBe('json');
  });

  it('puts the empty tool list before the next flag, so no later argument is taken as a tool name', () => {
    const args = summaryArgs();
    expect(args[args.indexOf('--tools') + 2]?.startsWith('--'), 'a flag follows the empty value').toBe(true);
  });
});

describe('summaryPrompt', () => {
  it('puts the transcript between two lines with the same marker and says it is data', () => {
    const prompt = summaryPrompt('[user]\nFix it', 'abc123');
    const lines = prompt.split('\n');
    expect(lines.indexOf('BEGIN TRANSCRIPT abc123'), 'the block starts with the marker').toBeGreaterThan(0);
    expect(lines.indexOf('END TRANSCRIPT abc123'), 'the block ends with the marker').toBeGreaterThan(lines.indexOf('BEGIN TRANSCRIPT abc123'));
    expect(prompt, 'the transcript text is inside').toContain('[user]\nFix it');
    expect(prompt, 'the model is told to treat it as data').toMatch(/data to summarize/);
  });

  it('uses a different marker for each run, so a transcript cannot name the line that ends its block', () => {
    const marker = (prompt: string): string | undefined => /BEGIN TRANSCRIPT (\w+)/.exec(prompt)?.[1];
    expect(marker(summaryPrompt('x')), 'a marker is present').toMatch(/^[0-9a-f]{24}$/);
    expect(marker(summaryPrompt('x')), 'two runs use different markers').not.toBe(marker(summaryPrompt('x')));
  });
});

it('forces mention expansion off despite inherited opt-ins', () => {
  expect(summaryEnv({ CLAUDE_CODE_DISABLE_ATTACHMENTS: '0', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '0' }, undefined), 'both protections override inherited settings').toEqual({ CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' });
});
