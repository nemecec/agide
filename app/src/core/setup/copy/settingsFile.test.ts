import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { replaceInCommand, rewriteSettings, shellPathAt, sourceSpellings } from './settingsFile';

const source = '/home/u/.claude';
const folders = sourceSpellings(source, source, ['/home/u']);
const spaced = '/home/x/Library/Application Support/agide/profiles/p/claude';

/** The settings with one hook command, rewritten for `target`. */
const rewrite = (command: string, target = spaced) => {
  const result = rewriteSettings(JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }), folders, target, true);
  const parsed = JSON.parse(result.text) as { hooks: { Stop: { hooks: { command: string }[] }[] } };
  return { command: parsed.hooks.Stop[0]!.hooks[0]!.command, rewritten: result.hookPathsRewritten, left: result.sourcePathReferencesLeft };
};

/** The words a POSIX shell makes of `command` when its first word is `printf '%s\n'`, with the variables of `env` set. */
const words = (command: string, env: Record<string, string> = {}): string[] =>
  execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } }).split('\n').slice(0, -1);

describe('the hooks rewrite and the quoting of the shell', () => {
  it('reproduces the review finding: an unquoted path into a target with a space stays one word', () => {
    const result = rewrite('bash ~/.claude/hooks/a.sh --x');
    expect(result.command, 'the space and nothing else is escaped').toBe('bash /home/x/Library/Application\\ Support/agide/profiles/p/claude/hooks/a.sh --x');
    expect(words(result.command.replace(/^bash /, '')), 'the shell reads the path as one word').toEqual([`${spaced}/hooks/a.sh`, '--x']);
    expect([result.rewritten, result.left], 'one rewritten, none left').toEqual([1, 0]);
  });

  it('writes the path as it is inside double quotes and inside single quotes', () => {
    expect(rewrite('"$HOME/.claude/hooks/a.sh" --x').command, 'double quotes').toBe(`"${spaced}/hooks/a.sh" --x`);
    expect(rewrite("'/home/u/.claude/hooks/a.sh' --x").command, 'single quotes').toBe(`'${spaced}/hooks/a.sh' --x`);
    expect(words(rewrite('"$HOME/.claude/hooks/a.sh" --x').command), 'one word in double quotes').toEqual([`${spaced}/hooks/a.sh`, '--x']);
  });

  it('escapes every character the shell treats specially in an unquoted place', () => {
    const odd = "/t/it's (a) $b `c` ;&|<>*?[]{}~#!\\\t";
    const result = rewrite('~/.claude/hooks/a.sh', odd);
    expect(words(result.command), 'the shell reads the exact path').toEqual([`${odd}/hooks/a.sh`]);
  });

  it('leaves a place where the path cannot be written and counts it as left', () => {
    expect(rewrite("'~/.claude/hooks/a.sh'", "/t/it's").command, "a ' inside single quotes").toBe("'~/.claude/hooks/a.sh'");
    const double = rewrite('"$HOME/.claude/hooks/a.sh"', '/t/$x');
    expect([double.command, double.rewritten, double.left], 'a $ inside double quotes is left and counted').toEqual(['"$HOME/.claude/hooks/a.sh"', 0, 1]);
    expect(rewrite('"$HOME/.claude/hooks/a.sh"', '/t/a`b').rewritten, 'a backtick inside double quotes').toBe(0);
    expect(rewrite('"$HOME/.claude/hooks/a.sh"', '/t/a"b').rewritten, 'a double quote inside double quotes').toBe(0);
    const newline = rewrite('~/.claude/hooks/a.sh', '/t/a\nb');
    expect([newline.command, newline.rewritten, newline.left], 'a newline anywhere').toEqual(['~/.claude/hooks/a.sh', 0, 1]);
  });

  it('follows the quoting through a command with several places', () => {
    const result = rewrite('cd "$HOME/.claude/hooks" && ./a.sh ~/.claude/hooks/b.sh \'x"y\' /home/u/.claude/hooks/c.sh');
    expect(result.command, 'quoted as it stands, then escaped twice').toBe(
      `cd "${spaced}/hooks" && ./a.sh /home/x/Library/Application\\ Support/agide/profiles/p/claude/hooks/b.sh 'x"y' /home/x/Library/Application\\ Support/agide/profiles/p/claude/hooks/c.sh`,
    );
    expect(result.rewritten, 'three places').toBe(3);
  });

  it('leaves a place that follows a backslash, and reads an escaped quote as no quote', () => {
    expect(rewrite('echo \\~/.claude/hooks/a.sh').command, 'an escaped tilde is no home path').toBe('echo \\~/.claude/hooks/a.sh');
    expect(rewrite('echo \\" ~/.claude/hooks/a.sh').command, 'the escaped quote opens nothing').toBe('echo \\" /home/x/Library/Application\\ Support/agide/profiles/p/claude/hooks/a.sh');
  });

  it('keeps the plain forms and touches no longer name', () => {
    const plain = '/t/p/claude';
    for (const form of ['~/.claude/hooks/a.sh', '$HOME/.claude/hooks/a.sh', '${HOME}/.claude/hooks/a.sh', '/home/u/.claude/hooks/a.sh']) {
      expect(rewrite(form, plain).command, form).toBe('/t/p/claude/hooks/a.sh');
    }
    for (const form of ['~/.claude-other/hooks/a.sh', '~/.claude/hooksx/a.sh']) expect(rewrite(form, plain).command, `${form} stays`).toBe(form);
  });
});

describe('a default value form of the shell', () => {
  const plain = '/t/p/claude';
  const escaped = '/home/x/Library/Application\\ Support/agide/profiles/p/claude';
  /** `:+` uses the word after it only when the variable is set. The word of `:?` is the text of an error message, so the shell never runs it. */
  const forms = [
    { form: ':-', env: {}, runs: true },
    { form: ':=', env: {}, runs: true },
    { form: ':+', env: { X: '1' }, runs: true },
    { form: ':?', env: {}, runs: false },
  ];
  const sources = ['$HOME/.claude', '~/.claude', '${HOME}/.claude', '/home/u/.claude'];

  it('reproduces the review finding: a path after :-, :+, :? and := is rewritten inside double quotes, and the shell reads the new path', () => {
    for (const [target, written] of [[spaced, spaced], [plain, plain]] as const) {
      for (const { form, env, runs } of forms) {
        for (const source of sources) {
          const result = rewrite(`"\${X${form}${source}/hooks/a.sh}" --x`, target);
          const label = `${form} ${source} into ${target}`;
          expect(result.command, `${label}: the path is written as it is inside quotes`).toBe(`"\${X${form}${written}/hooks/a.sh}" --x`);
          expect([result.rewritten, result.left], `${label}: one rewritten, none left`).toEqual([1, 0]);
          if (runs) expect(words(result.command, env), `${label}: the shell reads the new path as one word`).toEqual([`${target}/hooks/a.sh`, '--x']);
        }
      }
    }
  });

  it('escapes the path after the form outside quotes, as for any other place', () => {
    for (const [target, written] of [[spaced, escaped], [plain, plain]] as const) {
      for (const { form, env, runs } of forms) {
        for (const source of sources) {
          const result = rewrite(`\${X${form}${source}/hooks/a.sh} --x`, target);
          expect(result.command, `${form} ${source} into ${target}`).toBe(`\${X${form}${written}/hooks/a.sh} --x`);
          if (runs) expect(words(result.command, env), `${form} ${source} into ${target}: the shell reads the new path as one word`).toEqual([`${target}/hooks/a.sh`, '--x']);
        }
      }
    }
  });

  it('counts the place as left when the path cannot be written there', () => {
    const result = rewrite('"${X:-$HOME/.claude/hooks/a.sh}"', '/t/$x');
    expect([result.command, result.rewritten, result.left], 'a $ inside double quotes').toEqual(['"${X:-$HOME/.claude/hooks/a.sh}"', 0, 1]);
  });

  it('keeps the - of a longer name or path strict: nothing after a - that does not follow a colon is a place', () => {
    for (const command of ['a-$HOME/.claude/hooks/x', '--flag-/home/u/.claude/hooks/x', 'x:-a-$HOME/.claude/hooks/x']) {
      expect(rewrite(command, plain), `${command} stays`).toEqual({ command, rewritten: 0, left: 0 });
    }
  });
});

describe('the shell forms the scanner does not follow', () => {
  const forms = [
    ['a command substitution', 'P "$(P "$HOME/.claude/hooks/a.sh")"'],
    ['a here-document', 'cat <<EOF\n$HOME/.claude/hooks/a.sh\nEOF'],
    ["a $'...' string", "P $'x\\'y' $HOME/.claude/hooks/a.sh"],
    ['an unquoted backtick', 'P `echo $HOME/.claude/hooks/a.sh`'],
  ] as const;

  it.each(forms)('reproduces the review finding: leaves %s and counts it when the target needs escaping', (_name, command) => {
    expect(rewrite(command), 'left as it is and counted').toEqual({ command, rewritten: 0, left: 1 });
  });

  it.each(forms)('rewrites %s when the target needs no escaping', (_name, command) => {
    const result = rewrite(command, '/t/p/claude');
    expect(result.command, 'the plain path').toBe(command.replace('$HOME/.claude/hooks', '/t/p/claude/hooks'));
    expect([result.rewritten, result.left], 'one rewritten, none left').toEqual([1, 0]);
  });
});

describe('strings that are not shell commands', () => {
  const settings = {
    permissions: { allow: ['Read(~/.claude/hooks/**)', 'Bash(/home/u/.claude/hooks/a.sh:*)'] },
    env: { HOOKS: '/home/u/.claude/hooks' },
    statusLine: { type: 'command', command: '/home/u/.claude/hooks/s.sh' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.claude/hooks/a.sh' }] }] },
    apiKeyHelper: '~/.claude/hooks/key.sh',
  };
  const escaped = '/home/x/Library/Application\\ Support/agide/profiles/p/claude/hooks';

  it('reproduces the review finding: a permission rule and an env value get the path as it is, commands get it escaped', () => {
    const result = rewriteSettings(JSON.stringify(settings), folders, spaced, true);
    expect(JSON.parse(result.text), 'the plain path outside commands, the escaped one in them').toEqual({
      permissions: { allow: [`Read(${spaced}/hooks/**)`, `Bash(${spaced}/hooks/a.sh:*)`] },
      env: { HOOKS: `${spaced}/hooks` },
      statusLine: { type: 'command', command: `${escaped}/s.sh` },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: `${escaped}/a.sh` }] }] },
      apiKeyHelper: `${escaped}/key.sh`,
    });
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'every place rewritten, none left').toEqual([6, 0]);
  });

  it('writes a path that cannot go into a command as it is outside commands, and leaves it in the commands', () => {
    const result = rewriteSettings(JSON.stringify(settings), folders, '/t/a\nb', true);
    const parsed = JSON.parse(result.text) as typeof settings;
    expect(parsed.env.HOOKS, 'the env value').toBe('/t/a\nb/hooks');
    expect(parsed.statusLine.command, 'the command stays').toBe('/home/u/.claude/hooks/s.sh');
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'three rewritten, three commands left').toEqual([3, 3]);
  });

  it('reproduces the review finding: the command of an MCP server runs without a shell, so it gets the path as it is while a hook command gets it escaped', () => {
    const mcp = { mcpServers: { x: { type: 'stdio', command: '/home/u/.claude/hooks/a.sh', args: ['~/.claude/hooks/b.sh'], nested: { command: '$HOME/.claude/hooks/c.sh' } } } };
    const result = rewriteSettings(JSON.stringify({ ...mcp, hooks: settings.hooks, statusLine: settings.statusLine }), folders, spaced, true);
    expect(JSON.parse(result.text), 'plain below mcpServers at any depth, escaped in the commands beside it').toEqual({
      mcpServers: { x: { type: 'stdio', command: `${spaced}/hooks/a.sh`, args: [`${spaced}/hooks/b.sh`], nested: { command: `${spaced}/hooks/c.sh` } } },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: `${escaped}/a.sh` }] }] },
      statusLine: { type: 'command', command: `${escaped}/s.sh` },
    });
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'every place rewritten, none left').toEqual([5, 0]);
  });

  it('writes a path with a newline below mcpServers, since no shell reads it there', () => {
    const result = rewriteSettings(JSON.stringify({ mcpServers: { x: { command: '/home/u/.claude/hooks/a.sh' } } }), folders, '/t/a\nb', true);
    expect(JSON.parse(result.text), 'the plain path').toEqual({ mcpServers: { x: { command: '/t/a\nb/hooks/a.sh' } } });
  });

  it('treats a helper setting as a command only at the top level', () => {
    const nested = { env: { apiKeyHelper: '~/.claude/hooks/key.sh' } };
    expect(JSON.parse(rewriteSettings(JSON.stringify(nested), folders, spaced, true).text), 'not a command below the top').toEqual({ env: { apiKeyHelper: `${spaced}/hooks/key.sh` } });
  });
});

describe('the text of a settings file with nothing to rewrite', () => {
  it('stays byte for byte the same, numbers that JSON.stringify would change included', () => {
    const text = '{"a": 1.0, "b": 12345678901234567890, "c": "\\u2028", "d": 1e999, "e": "~/.claude/other"}';
    const result = rewriteSettings(text, folders, spaced, true);
    expect(result.text, 'the original text').toBe(text);
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'nothing rewritten, one place left').toEqual([0, 1]);
  });
});

describe('shellPathAt and replaceInCommand', () => {
  it('writes a path for each quote state or refuses it', () => {
    expect([shellPathAt('/a b', 'none'), shellPathAt('/a b', 'double'), shellPathAt('/a b', 'single')], 'a space').toEqual(['/a\\ b', '/a b', '/a b']);
    expect([shellPathAt("/a'b", 'single'), shellPathAt('/a\\b', 'double'), shellPathAt('/a\nb', 'none')], 'what cannot be written').toEqual([undefined, undefined, undefined]);
  });

  it('builds the replacement with a function, so a $ in the path is not a pattern of the replacement', () => {
    expect(replaceInCommand('x /s/hooks', /\/s\/hooks/g, "/t/$&$1'").text, 'the path as written, escaped').toBe("x /t/\\$\\&\\$1\\'");
  });
});
