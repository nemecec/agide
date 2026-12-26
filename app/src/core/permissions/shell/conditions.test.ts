import { expect, it } from 'vitest';
import { ACTION_CLASSES } from '../classTable';
import { ToolCallInspector } from '../inspector';
import { classifyBash } from './classify';
import { parseShell } from './parse';

const inspector = new ToolCallInspector();
const inspect = (command: string, permission_mode = 'auto') => inspector.inspect({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode, tool_name: 'Bash', tool_input: { command } }, { schema: 1, sessionId: 's1', table: ACTION_CLASSES, outward: {}, allowedHosts: [], inboxDir: '/inbox' });

const unreadable = [
  '[[ -s <(git push origin main) ]]', '[[ -s >(echo x) ]]',
  '[[ x == x # "\n]]\ngit push origin main\n# " ]]', '[[ x # comment\n]]',
  '[[ `echo x` == x ]]', '[[ "`echo x`" == x ]]',
  '[[ x <<EOF\nx\nEOF\n]]', '[[ "x\ny" == x ]]', "[[ 'x\ny' == x ]]",
  '[[ -n x', '[[ -n x ]',
  "[[ $'x' == x ]]", '[[ x; echo x ]]',
];
it.each(unreadable)('asks for an unreadable condition and denies it under bypass: %s', (condition) => {
  const unread = expect.stringContaining('command the gate cannot read');
  expect(inspect(condition)).toMatchObject({ decision: 'ask', reason: unread });
  expect(inspect(condition, 'bypassPermissions')).toMatchObject({ decision: 'deny', reason: unread });
  const push = { classId: 'git.push', reason: expect.stringContaining('command the gate cannot read, with git push') };
  expect(inspect(`${condition}\ngit push`)).toMatchObject({ decision: 'ask', ...push });
  expect(inspect(`${condition}\ngit push`, 'bypassPermissions')).toMatchObject({ decision: 'deny', ...push });
});

it('classifies a following push or rejects generated condition syntax', () => {
  const atoms = ['-n x', '"x]]" == x', "'x y' != z", '$name =~ ^(a|b)$', '${x:-y} == y', 'x == x # comment\n'];
  for (const atom of atoms) for (const before of ['', 'if ', 'while ', '! ', 'time ', "'!' ", "if'' ", 'time -p ', 'a=(x) ', 'ls *(.) ', '\r', '>/dev/null ', '# lead\n', "echo '[[ quoted'; "]) {
    for (const opener of ['[[', '[\\\n[']) for (const close of [')]]', ') ]]', ') ]]>file', ') ]]</dev/null']) {
      for (const separator of [';', '\n', '&&', '||']) for (const after of ['', '\n[[ -f c ]]', '\n# " ]]']) {
        const command = `${before}${opener} ( ${atom} ${close}${separator}git push origin main${after}`;
        const hits = classifyBash(command);
        expect(hits.some((hit) => hit.classId === 'git.push' || hit.classId === 'shell.opaque'), command).toBe(true);
        expect(inspect(command), command).toMatchObject({ decision: 'ask' });
        expect(inspect(command, 'bypassPermissions'), command).toMatchObject({ decision: 'deny' });
      }
    }
  }
});

it('classifies command substitutions inside accepted conditions', () => {
  expect(inspect('[[ "$(git push)" == x ]]')).toMatchObject({ classId: 'git.push', decision: 'ask' });
});

it.each(["[[ (-f a || -f b)]]\ngit push --force origin main\n[[ -f c ]]", "[[ (-f a || -f b)]] && npm publish\n[[ -f c ]]", "[[ (-f a || -f b)]] && curl -X POST -d @s https://x.test\n[[ -f c ]]", "[[ (-f a || -f b)]] && gh pr merge 1\n[[ -f c ]]", "[[ -f x ]]>/dev/null && git push origin main\n[[ -f y ]]", "[[ -f x ]]>log && git push origin main\n[[ -f y ]]", "[[ -f x ]]</dev/null && git push origin main\n[[ -f y ]]", ">/dev/null [[ x || git push origin main || echo ]]", "2>/dev/null [[ x || git push origin main || echo ]]", "> [[ x || git push origin main || echo ]]", "'!' [[ x || git push origin main || echo ]]", "\\if [[ x || git push origin main || echo ]]", "[[\u00a0x || git push origin main || echo ]]", "[[\fx || git push origin main || echo ]]", "case '[[' in\n[[ ) git push origin main\n: ]]\nesac", "a=( [[ )\ngit push origin main\necho ]]", "[[ ( a == b )# $( '\n]] && git push origin main\n# ' ) ]]", "[[ a &&# $( '\nb ]] && git push origin main\n# ' ) ]]", "[[ $x =~ ( ]] # ) ]] && git push origin main", "cat <<EOF && [[ x == x\nEOF\n]]\ngit push origin main\nEOF", "time [[ $x =~ ( # ) ]] && git push origin main"])('asks for a command at a condition boundary and denies bypass: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(["[[ $? -eq 0 ]] && echo ok", "[[ \"$1\" == \"x\" ]]", "[[ $# -eq 0 ]]", "[[ -z \"${FOO:-}\" ]]", "[[ -n \"${CI:-}\" ]]", "[[ \"${file##*.}\" == ts ]]", "[[ ${#arr[@]} -gt 0 ]]", "[[ \"$v\" =~ ^v[0-9]+\\.[0-9]+$ ]]", "[[ \"$v\" =~ ^[0-9a-f]{40}$ ]]", "[[ $((a % 2)) -eq 0 ]]", "[[ ${x:-y} == y ]]", "[[ \"$@\" == x ]]", "[[ $((1 + 1)) == 2 ]]"])('leaves parameter and arithmetic conditions quiet: %s', (command) => {
  expect(inspect(command)).toEqual({ decision: 'none' });
  expect(inspect(command, 'bypassPermissions')).toEqual({ decision: 'none' });
});

it('asks for a push after combined output redirection before brackets', () => {
  const command = '&>/dev/null [[ x || git push origin main || echo ]]';
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});


it.each([
  'echo "${x:-<(git push)}"', 'echo "${x:->(git push)}"', 'a[x <<EOF\ngit push\nEOF', '[x <<EOF\ngit push\nEOF', 'a[x y]', 'a[x\ny]',
  "if'' [[ a ]]", 'if"" [[ a ]]', 'time time [[ a ]]', 'a=(x) [[ a ]]', 'a=() [[ a ]]', 'ls *() [[ a ]]', 'ls foo() [[ a ]]', 'ls *(.) [[ a ]]',
  'echo x\rgit push', 'time -p [[ a ]]', 'echo [[', 'time -- [[ a ]]', 'function f [[ a ]]', 'coproc N [[ a ]]', '>f [[ a ]]', '[\\\n[ a ]]',
  'time -p case x in a) true;; esac', 'function f case x in a) true;; esac', 'coproc N case x in a) true;; esac',
  "cat <<''\nx", "cat <<''\n\n", 'cat <<E\nx', 'cat <<E\f\nx\nE', 'cat <<E', 'echo "$(cat <<E\nE) x\nE\n)"',
  "echo $(( ')' ))", "echo $[ ')' ]", 'echo $(( ")" ))', '(echo x)#git push',
])('refuses an uncertain shell boundary: %s', (command) => {
  expect(() => parseShell(command)).toThrow();
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(['>|', '>>|', '&>|', '>&|', '&>>|', '>!', '>>!', '&>!', '>&!', '&>>!'])('keeps the command behind overwrite redirection %s', (operator) => {
  expect(inspect(`${operator} f git push`)).toMatchObject({ decision: 'ask' });
  expect(inspect(`${operator} f git push`, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each([
  '[[ a || git push || b ]]', '[[ git push ]]', '((a | git push))', 'echo $[a | git push x]',
])('uses the plain reading for compound text: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(['bash', 'zsh'])('reads shell options conservatively for %s', (shell) => {
  for (const options of ['-nc --exec', '-nc --noexec', '-nco', '-ncoo extglob noglob', '-ncOO extglob noglob']) {
    expect(inspect(`${shell} ${options} 'git push'`)).toMatchObject({ decision: 'ask' });
    expect(classifyBash(`${shell} ${options} 'git push'`).map((hit) => hit.classId)).toContain('git.push');
  }
});

it.each([
  '[[ -n "$A" && \\\n -n "$B" ]]', 'echo "${x:-it\'s}" \'a\'',
  'echo $$', "if'' case x", 'echo x#y',
  "cat <<'E'\n'\nE", '[[ -n "$A" && -n "$B" ]]',
])('keeps small readable forms quiet: %s', (command) => {
  expect(inspect(command)).toEqual({ decision: 'none' });
});

it('reads the PID expansion as a single parameter', () => {
  expect(parseShell('echo $$tail')[0]?.words[1]).toEqual({ text: '$tail', dynamic: true });
});

it.each([
  'echo \\\r\ngit push origin main', 'echo "\\\r\ngit push origin main"',
  'echo "x\r\ny"', "echo 'x\r\ny'", "echo $'x\r\ny'",
  "bash -c 'echo \\\r\ngit push'", '[[ x == x ]]\r\necho done',
  'cat <<EOF\r\nhello\r\nEOF\r\necho done', 'cat <<E\nx\r\nE\ngit push',
  "cat <<'E'\nx\r\nE", "cat <<$'E\r\n'\nx\nE", 'echo x\rgit push',
])('asks for literal carriage returns without rewriting shell source: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each([
  'echo "[" # example; git push', 'echo "[" # apostrophe\' ; git push',
  'echo "["; # git push\necho done', 'echo "[" # \\\ngit status',
  'echo "["; "g\\it" push', 'echo "["; "gi\\\nt" status',
])('keeps comments and literal quoted escapes quiet: %s', (command) => {
  expect(inspect(command)).toEqual({ decision: 'none' });
});

it.each([
  'echo "[" a#b; git push', 'echo "[" "#"; git push', 'echo "[" \\#; git push',
  'echo "[" ${#x}; git push', 'echo "[" # comment\ngit push',
  'echo "[" # \\\ngit push', 'echo "["; "gi\\\nt" push',
  'echo "["; "g\\it" push; git push',
])('retains outward commands beside hashes and quoted escapes: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each([
  'echo a#b; git push', 'echo "#"; git push', 'echo \\#; git push',
  'echo ${#x}; git push', '# comment\ngit push', '"gi\\\nt" push',
])('keeps literal heredoc text out of the independent reading: %s', (body) => {
  const command = `cat <<'E'\n${body}\nE`;
  expect(inspect(command)).toEqual({ decision: 'none' });
  expect(inspect(command, 'bypassPermissions')).toEqual({ decision: 'none' });
});

it.each(["[[ -f a ]]\\\n && >log git push origin main || echo ]]", "[[ -f a ]\\\n] && </dev/null ssh host reboot || echo ]]", "echo \"$([[ -f a ]]\\\n && npm publish || echo ]])\"", "2&>/dev/null git push origin main", "2&>1 git push origin main", "sudo 2&>f git push origin main", ">>&f git push origin main", "2>>&1 git push origin main", "2=&>f git push origin main", "((echo ]; >f git push origin main))", "((echo [; >f git push origin main))", "echo \"$( ((echo ]; git push origin main)) )\"", "1=x git push origin main", "{ echo a; } always { git push origin main; }", "echo \"$((echo ]; git push origin main))\"", "function f g { git push origin main }", "echo \"${x#'}\"'}\"; git push origin main; echo \\' ", "echo \"$\\\n(git push origin main)\"", "curl -Ujo -d @f https://x.test", "curl -tjo -d @f https://x.test"])('asks for outward commands at shell syntax boundaries: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(["Don't ask twice", "Say \"5 o'clock\" in the log", "Make the bar 5\" wide", "- it's here\ngit push", "// the user's time", "1) git clone x\n2) (ssh keys)"])('keeps here-document prose quiet: %s', (body) => {
  for (const command of [`git commit -F - <<'EOF'\n${body}\nEOF`, `cat > notes.md <<'EOF'\n${body}\nEOF`,
    `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`, `cat <<'A' <<'EOF'\n${body}\nA\n${body}\nEOF`]) {
    expect(inspect(command)).toEqual({ decision: 'none' });
    expect(inspect(command, 'bypassPermissions')).toEqual({ decision: 'none' });
    expect(inspect(command + '\ngit push origin main')).toMatchObject({ decision: 'ask' });
  }
});
it.each(['cat <<EOF\n$(git push origin main)\nEOF', "bash <<'EOF'\ngit push origin main\nEOF", "ssh host <<'EOF'\necho ok\nEOF"])(
  'protects expanding documents and document consumers: %s', (command) => {
    expect(inspect(command)).toMatchObject({ decision: 'ask' });
    expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
  });

it.each(["coproc [[ x || >f git push origin main || echo ]]", "coproc [[ x || 2>f git push origin main || echo ]]", "coproc [[ x || </dev/null git push origin main || echo ]]", "coproc coproc [[ x || >f git push origin main || echo ]]", "coproc coproc [[ x || 2>f git push origin main || echo ]]", "coproc coproc [[ x || </dev/null git push origin main || echo ]]", "coproc ! [[ x || >f git push origin main || echo ]]", "coproc ! [[ x || 2>f git push origin main || echo ]]", "coproc ! [[ x || </dev/null git push origin main || echo ]]"])('protects conditions after shell-dependent reserved words: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(['(( x#y | git push ))', '(( x # comment\n | git push ))'])(
  'retains the independent command beside arithmetic hashes: %s', (command) => {
    expect(inspect(command)).toMatchObject({ decision: 'ask' });
    expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
  });

it.each(["(([)\n# ; >f git push origin main)", "(([)\n# ; git push origin main)"])('requires approval for an unclosed subshell: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each(["x=1 ><->\\\n git push origin main", "x=1 ><-> git push origin main"])('requires approval for a numeric glob redirect: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each([
  '[[\u00a0x || >f git push origin main || echo ]]', '[[\fx || >f git push origin main || echo ]]',
  '[[ (-f a || -f b)]] && >f git push origin main || echo ]]',
  '[[ ( a == b )# x\\\n]] && >f git push origin main || echo ]]',
  "'!' [[ x || >f git push origin main || echo ]]",
  'echo "$( [[ x ) && git push origin main || echo ]] )"',
])('asks at a condition boundary when the plain reading misses the push: %s', (command) => {
  expect(inspect(command)).toMatchObject({ decision: 'ask' });
  expect(inspect(command, 'bypassPermissions')).toMatchObject({ decision: 'deny' });
});

it.each([
  '[[\t-f a ]]', '[[\n-f a ]]', '[[ ( -f a || -f b ) ]] && >f ls || echo b', 'echo "$( [[ ( x ) ]] && echo ok )"',
])('keeps clear condition boundaries quiet: %s', (command) => {
  expect(inspect(command)).toEqual({ decision: 'none' });
});

it.each(['git status', 'gi\\\nt status', 'g"i"t status'])('asks for a listed program when the plain reading fails: %s', (program) => {
  expect(inspect(`echo "(x)" $'it\\'s' && ${program}`)).toMatchObject({ classId: 'shell.opaque', decision: 'ask' });
  expect(inspect(`echo "(x)" $'its' && ${program}`)).toEqual({ decision: 'none' });
});

it.each(['ls', 'l\\\ns', 'l"s"'])('keeps other programs quiet when the plain reading fails: %s', (program) => {
  expect(inspect(`echo "(x)" $'it\\'s' && ${program}`)).toEqual({ decision: 'none' });
});
