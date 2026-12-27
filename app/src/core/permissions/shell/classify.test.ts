import { describe, expect, it, vi } from 'vitest';
import { cpuMilliseconds } from '../../fixtures/cpuTime';
import * as parser from './parse';
import { classifyBash } from './classify';

const raw = String.raw;
const classes = (command: string): string[] => classifyBash(command).map((hit) => hit.classId);
const PUSH = ['git.push'];
const OPAQUE = ['shell.opaque'];

/** One test per command, so a failure names the command. */
const each = (title: string, expected: readonly string[], commands: readonly string[]): void => {
  it.each(commands)(`${title}: %s`, (command) => {
    expect(classes(command), `classes of ${command}`).toEqual(expected);
  });
};

describe('shell classifier: the command behind the grammar', () => {
  each('finds the push', PUSH, [
    'git \\\n  push origin main',
    'npm test && \\\n  git push',
    'X=1 \\\n  git push',
    'sudo \\\n  git push',
    'git push&>/dev/null',
    'git push&>>log',
    '> >(tee log) git push',
    '2> >(tee log) git push',
    '{fd}>log git push',
    '! git push',
    'while true; do git push; done',
    'until git push; do true; done',
    'if false; then true; elif git push; then true; else true; fi',
    'if false; then true; else git push; fi',
    'for x do git push; done',
    'select x do git push; done',
    'coproc git push',
    'coproc P { git push; }',
    'repeat 2 git push',
    'function f { git push; }',
    'function f() { git push; }',
    'git $"push"',
    'X+=1 git push',
  ]);

  each('finds the push that runs when a value is built', PUSH, [
    'echo $((git push); true)',
    'echo $((git push) )',
    'echo ${x:-{}; git push; echo }',
    raw`echo ${'$'}{x:-"}'"$(git push)"'"}'"' \'`,
    raw`echo ${'$'}{x:-$'\'}' $(git push) \'}`,
    'echo "${x:-"}$(git push)"}"',
    'echo "`git \\"push\\"`"',
    'echo $[ $(git push) + 1 ]',
    'echo $[ `git push` + 1 ]',
    '(( $(git push) + 1 ))',
  ]);

  each('finds the push after text that only looks like a heredoc', PUSH, [
    '(( mask = 1 << 3 ))\ngit push',
    'echo $[1<<2]\ngit push',
    'cat <<E\\\nOF\nx\nEOF\ngit push',
    'cat <<EOF\nEO\\\nF\ngit push',
    'cat <<EOF\n`a \\`git push\\` b` \\` `c`\nEOF',
  ]);

  each('asks for text it cannot read', OPAQUE, [
    'echo ${ git push; }',
    'echo "${| git push; }"',
    'cat <<EOF\n${ git push; }\nEOF',
    'cat <<"a\\"b"\nx\na"b\ngit push',
    `echo ${'${x:-"'.repeat(20)}a${'"}'.repeat(20)}`,
    `echo ${'x'.repeat(100_001)}`,
    'X=$(date)',
    '<(date)',
  ]);

  each('names the push in text it cannot read', ['shell.opaque', 'git.push'], [
    "cat <<$'EOF'\nx\nEOF\ngit push",
    'cat <<"\\\\E"\nx\n\\E\ngit push\n\\\\E',
    'cat <<$(x)\nx\n$(x)\ngit push',
    'cat <<`x`\nx\n`x`\ngit push',
    'arr=(a b); git -C x push',
    'for ((i = 0; i < 3; i++)); do git -C x push && break; done',
    'case a in a) git push;; esac',
    'echo $(case a in a) git push;; esac)',
    'for ((i = 0; i < 1; i++)) do git push; done',
    'git -C x push\r\n',
    'out="$(git push)"; arr=(a b)',
    "arr=(a b); git push; echo $'it\\'s'",
    'arr=(a b)\ncat <<E\nx\nE\ngit push',
    'cat <<E\ngit push\nE\narr=(a b)',
  ]);

  each('keeps the push beside a nested command it cannot read', ['git.push', 'shell.opaque'], [`git push; sh -c 'arr=(a b)'`, `sh -c "git push; sh -c 'arr=(a b)'"`]);

  it('names every action of a command it cannot read, with what each one reaches', () => {
    expect(classifyBash('arr=(a b); git push -f origin main; ssh host; git fetch; ls')).toEqual([
      { classId: 'shell.opaque', reason: 'command the gate cannot read' },
      { classId: 'git.push', audience: 'origin main', hard: true },
      { classId: 'remote.shell', audience: 'host' },
      { classId: 'read' },
    ]);
    expect(classes('case "$(uname)" in Darwin*) npm publish ;; esac'), 'a publishing command in a case branch').toEqual(['shell.opaque', 'package.publish']);
  });

  it.each(['"$x"', '$x', '"$(git branch --show-current)"', '`git branch --show-current`', '"-f"'])('keeps the floor of a push in a command it cannot read: %s', (ref) => {
    expect(classifyBash(`arr=(a b); git push origin ${ref}`)).toContainEqual(expect.objectContaining({ classId: 'git.push', hard: true }));
  });

  it('sets no floor for a push to a branch with a literal beginning', () => {
    expect(classifyBash('arr=(a b); git push origin "feature/$x"')).toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }, { classId: 'git.push', audience: 'origin feature/$x' }]);
  });

  it('reads a very long command with many different actions without falling behind', () => {
    const pushes = Array.from({ length: 60_000 }, (_, at) => `git push r${at}`).join(';');
    const start = cpuMilliseconds();
    expect(new Set(classes(`arr=(a b);${pushes}`))).toEqual(new Set(['shell.opaque', 'git.push']));
    expect(cpuMilliseconds() - start, 'milliseconds of processor time').toBeLessThan(8_000);
  });

  each('names no action in a command it cannot read when none stands in it', OPAQUE, [
    'arr=(a b)', 'arr=(a b); echo git push', "arr=(a b); echo 'git push'", 'case "$1" in a) echo git push;; esac', 'ls\r\n',
  ]);

  each('finds nothing outward', [], ['', '   ', '# git push', 'X=1', '{', 'function', 'if', 'echo git push', 'printf %s "git push"', 'function git', 'for x in a b; do echo "$x"; done', "echo '$(git push)'"]);
});

describe('shell classifier: everyday commands', () => {
  each('finds nothing outward', [], [
    'diff <(git show a:x) <(git show b:x)',
    'while read -r l; do echo "$l"; done < <(git log --oneline)',
    'echo "${x%"${x##*[![:space:]]}"}"',
    'echo "${x//\\"/}" ${y:-{}}',
    'if (($# > 0)); then shift; fi',
    'echo $(( (a + b) * 2 ))',
    'echo $[ `date` + 1 ]',
    'cat <<"E"\ngit push\nE',
    "cat <<'\\\\E'\nx\n\\E\ngit push\n\\\\E",
    'cat > f <<EOF\n$HOME ${x} $((1 << 2))\nEOF',
    'ls -la 2>&1 | grep -v x &> /dev/null',
    'git log --format=%H -n 1 && \\\n  git status',
    'ls | xargs -I{} sh -c \'cd {} && git status\'',
    'bash -euo pipefail script.sh',
    'time make -j8 >out 2>err',
  ]);
});

describe('shell classifier: program names', () => {
  each('finds the push of git called by another name', PUSH, ['/usr/local/bin/git push', 'GIT push', '/usr/bin/Git push', '=git push', '/usr/lib/git-core/git-push origin main']);

  it('reads names that every JavaScript object has as ordinary programs', () => {
    for (const name of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
      expect(classes(`${name} -x; git push`), `push after ${name}`).toEqual(PUSH);
      expect(classes(`gh ${name} x; git push`), `push after gh ${name}`).toEqual(['github.approve', 'git.push']);
    }
  });

  it('gives each command of a line its own class, in reading order', () => {
    expect(classes('gh pr view 1; ssh host; curl -d a https://x.test && npm publish'), 'classes in order').toEqual(['read', 'remote.shell', 'http.write', 'package.publish']);
  });
});

describe('shell classifier: wrappers', () => {
  each('finds the push behind', PUSH, [
    'env git push',
    'env -i git push',
    'env A=1 B=2 git push',
    'env --unset A git push',
    'env -C /tmp git push',
    'env --chdir /tmp git push',
    'env -P /usr/bin git push',
    'env --argv0 x git push',
    'env -iu A git push',
    'env -- A=1 git push',
    'builtin command git push',
    'exec -a name git push',
    'time -f %e git push',
    'time --format %e --output f git push',
    'time -ao f git push',
    'timeout -s KILL 5 git push',
    'timeout --signal KILL --kill-after 1 5 git push',
    'timeout -k 1 5 git push',
    'timeout -- 5 git push',
    'timeout --foreground 5 git push',
    'nice git push',
    'nice -5 git push',
    'nice --adjustment 5 git push',
    'stdbuf -oL git push',
    'stdbuf -i 0 -o L -e L git push',
    'stdbuf --input 0 --output L --error L git push',
    'noglob git push',
    'nocorrect git push',
    '- git push',
    'sudo git push',
    'sudo -g staff -h host -p prompt -C 3 git push',
    'sudo -D /tmp -R / -T 5 -U bob -r role -t type git push',
    'sudo --user bob --group staff git push',
    'sudo --user=bob git push',
    'sudo --us bob git push',
    'sudo --host h --prompt p --close-from 3 --chdir / --chroot / git push',
    'sudo --command-timeout 5 --other-user bob --role r --type t git push',
    'sudo -nu bob git push',
    "sudo -s 'git push'",
    'sudo A=1 git push',
    'watch git push',
    'watch -n 5 git push',
    'watch --interval 5 git push',
    'watch -d git push',
    "watch 'git push'",
    'sudo env timeout 5 nice git push',
  ]);

  it('finds the push behind xargs and each of its options', () => {
    for (const options of ['', '-n 1', '-L 1', '-P 4', '-s 100', '-d x', '-E end', '-a file', '-R 5', '-S 100', '-0n 1', '-0', '-l', '-t -r', '--max-args 1', '--max-procs 4', '--max-chars 9', '--delimiter x', '--arg-file f', '--process-slot-var v', '--max-args=1']) {
      expect(classes(`ls | xargs ${options} git push`), `xargs ${options}`).toEqual(PUSH);
    }
    for (const options of ['-I {}', '-I{}', '-0I {}', '-J %']) expect(classes(`ls | xargs ${options} git push origin {}`), `xargs ${options}`).toEqual(PUSH);
  });

  each('asks when the wrapped command itself is not known', OPAQUE, [
    'ls | xargs git',
    'ls | xargs gh pr',
    'ls | xargs sudo',
    'ls | xargs bash',
    'ls | xargs sh -c',
    'ls | xargs -I{} git {}',
    'ls | xargs -I % sh -c %',
    'ls | xargs -I% sh -c %',
    'ls | xargs -0I % sh -c %',
    'ls | xargs -J % git %',
    'ls | xargs -i sh -c {}',
    'ls | xargs -i% sh -c %',
    'ls | xargs --replace=% sh -c %',
    'ls | xargs -I {} {}',
    'sudo $CMD',
    'timeout $T git push',
    'env A=$B git push',
    "env -vS 'git push'",
    "env -u A -S 'git push'",
    "env --split-string='git push'",
    "env --split-string 'git push'",
    "env --split 'git push'",
  ]);

  each('finds nothing outward', [], ['env', 'env A=1', 'env -u', 'sudo -v', 'xargs', 'ls | xargs', 'ls | xargs -n 1', 'ls | xargs -I{} git checkout {}', 'ls | xargs -I{} cp {} x', 'ls | xargs git add', 'timeout 5', 'watch -n 5 git status', 'nohup', 'env -u S ls', 'env A=1 ls -S', 'env du x -S']);

  it('reads a chain of wrappers and asks when xargs is nested deeper than it reads', () => {
    expect(classes(`${'env '.repeat(20_000)}git push`), 'long chain of env').toEqual(PUSH);
    expect(classes(`${'xargs '.repeat(16_000)}git push`), 'long chain of xargs').toEqual(OPAQUE);
    expect(classes('xargs xargs git push'), 'two levels of xargs').toEqual(PUSH);
  });

  it('asks for a git alias set through the environment', () => {
    for (const command of ['GIT_CONFIG_KEY_0=alias.p git p', 'GIT_CONFIG_PARAMETERS="\'alias.p=push\'" git p', 'env A=1 GIT_CONFIG_KEY_12=alias.p git p', 'env -u A GIT_CONFIG_KEY_0=alias.p git p', 'env -- GIT_CONFIG_KEY_0=ALIAS.p git p', 'export GIT_CONFIG_KEY_0=alias.p', 'declare -x GIT_CONFIG_KEY_0=alias.p', 'typeset -x GIT_CONFIG_KEY_0=alias.p', 'readonly GIT_CONFIG_KEY_0=alias.p', 'local GIT_CONFIG_KEY_0=alias.p']) {
      expect(classifyBash(command), command).toEqual([{ classId: 'shell.opaque', reason: 'a git alias set outside the command the gate reads' }]);
    }
    for (const command of ['GIT_CONFIG_KEY_0=user.name git status', 'env GIT_CONFIG_KEY_0=user.name git status', 'export PATH=/x', 'env ls GIT_CONFIG_KEY_0=alias.p']) expect(classes(command), command).toEqual([]);
  });
});

describe('shell classifier: shells and sourced files', () => {
  each('finds the push in the string of', PUSH, [
    "sh -c 'git push'",
    "dash -c 'git push'",
    "ksh -c 'git push'",
    "/bin/zsh -ic 'git push'",
    "bash -x -c 'git push'",
    "bash -c -x 'git push'",
    "bash -c -- 'git push'",
    "bash -o pipefail -c 'git push'",
    "bash -euo pipefail -c 'git push'",
    "bash +o posix -c 'git push'",
    "bash -O extglob -c 'git push'",
    "zsh -opipefail -c 'git push'",
    "bash --rcfile f -c 'git push'",
    "bash --init-file f -c 'git push'",
    "zsh --emulate sh -c 'git push'",
    "bash --norc -c 'git push' name arg",
  ]);

  it('asks for a shell that reads its script from input', () => {
    for (const shell of ['bash', 'sh -', 'bash -s', 'bash -s -- --yes', 'bash -s arg', 'bash -e', 'bash -i', 'bash --login', 'bash -o pipefail', 'bash /dev/stdin', 'bash /dev/fd/3']) {
      expect(classifyBash(`cat x | ${shell}`), shell).toEqual([{ classId: 'shell.opaque', reason: 'a shell that reads its script from input' }]);
    }
  });

  each('asks for', OPAQUE, [
    'sh -c',
    'sh -c "$X"',
    'sh $X',
    'bash "$X.sh"',
    'bash <(date) --yes',
    'bash <(date)',
    "sh -c \"sh -c 'eval x'\"",
    'eval ls',
    'eval "$(date)"',
    'source',
    '. ./env.sh',
    'source $X/activate',
    'source ./deactivate',
    'source ./activate.sh',
    'source <(date)',
  ]);

  it('asks for a script nested deeper than it reads', () => {
    const nest = (levels: number): string => Array.from({ length: levels }).reduce<string>((inner) => `sh -c '${inner.replaceAll("'", raw`'\''`)}'`, 'git push');
    expect(classes(nest(4)), 'four levels are read').toEqual(PUSH);
    expect(classes(nest(5)), 'five levels are not').toEqual(OPAQUE);
  });

  each('finds nothing outward', [], ["sh -c 'ls'", 'bash script.sh', 'bash -x script.sh "$X"', 'bash --version', 'bash --help', '. bin/activate', 'source activate']);
});

describe('shell classifier: find', () => {
  each('finds the push behind', PUSH, [
    raw`find . -exec git push {} \;`,
    raw`find . -execdir git push \;`,
    raw`find . -ok git push \;`,
    raw`find . -okdir git push ';'`,
    'find . -exec git push {} +',
    raw`find . -exec ls {} \; -exec git push \; -print`,
    raw`find . -exec sh -c 'git push' \;`,
  ]);
  each('finds nothing outward', [], ['find . -name git -o -name push', raw`find . -exec ls {} \; -name git push`, 'find . -exec', 'find .']);

  it('reads a chain of nested -exec once and asks when it is deeper than it reads', () => {
    const start = cpuMilliseconds();
    expect(classes(`find ${'-exec find '.repeat(24)}`), 'a long chain is not readable').toEqual(OPAQUE);
    expect(classes('find . -exec find . -exec git push'), 'a short chain is read').toEqual(PUSH);
    expect(cpuMilliseconds() - start, 'milliseconds of processor time for both').toBeLessThan(8_000);
  });
});

describe('shell classifier: git', () => {
  each('finds the push after the options', PUSH, [
    'git -C /repo push',
    'git -C "$DIR" push',
    'git -c a.b=c push',
    'git -ca.b=c push',
    'git -c user.name="$NAME" push',
    'git --config-env a.b=X push',
    'git --config-env=a.b=X push',
    'git --git-dir .git push',
    'git --work-tree . push',
    'git --namespace n push',
    'git --super-prefix p push',
    'git --attr-source HEAD push',
    'git -p push',
  ]);
  each('asks for', OPAQUE, [
    'git -c',
    'git -c alias.p=push p',
    'git -c ALIAS.p=push p',
    'git -calias.p=push p',
    'git -c "$X" p',
    'git -c "${X}s.p=push" p',
    'git --config-env',
    'git --config-env alias.p=X p',
    'git --config-env=ALIAS.p=X p',
    'git --config-env "$X" p',
    'git $X push',
    'git -C . $X',
    'git config --global Alias.p push',
  ]);
  each('classes as remote', ['remote.shell'], ['git send-email x.patch', 'git -C . send-email x.patch']);
  each('classes as a read', ['read'], ['git fetch', 'git pull', 'git ls-remote', 'git clone https://x.test/a']);
  each('finds nothing outward', [], ['git', 'git --version', 'git stash push', 'git config user.name', 'git log alias.x', 'git commit -m push']);

  it('marks every form of a forced push or a deletion as hard', () => {
    const forced = ['--force', '--force-with-lease', '--force-with-lease=main:abc', '--force-if-includes', '--delete', '--mirror', '--prune', '--dele', '-f', '-d', '-uf', '-fu', '-4f', '-qd'];
    for (const flag of forced) expect(classifyBash(`git push ${flag} origin x`), flag).toEqual([{ classId: 'git.push', audience: 'origin x', hard: true }]);
    for (const ref of ['+main', ':main', 'main +x', 'main :x']) expect(classifyBash(`git push origin ${ref}`), ref).toEqual([{ classId: 'git.push', audience: `origin ${ref}`, hard: true }]);
    expect(classifyBash('git push --repo=origin +main'), 'forced ref after --repo=').toEqual([{ classId: 'git.push', audience: '+main', hard: true }]);
  });

  it('leaves an ordinary push without the hard mark', () => {
    for (const flags of ['-u', '--set-upstream', '--tags', '--dry-run', '--porcelain', '--no-verify', '-q', '--follow-tags']) {
      expect(classifyBash(`git push ${flags} origin HEAD:refs/heads/x`), flags).toEqual([{ classId: 'git.push', audience: 'origin HEAD:refs/heads/x' }]);
    }
    expect(classifyBash('git push'), 'push without arguments').toEqual([{ classId: 'git.push' }]);
  });
});

describe('shell classifier: gh', () => {
  each('classes as a comment', ['github.comment'], [
    'gh pr comment 1',
    'gh issue comment 1',
    'gh pr review 1',
    'gh pr review 1 -c -b x',
    'gh api repos/a/b/issues/comments/1 -X PATCH',
    'gh api repos/a/b/pulls/1/comments --raw-field body=x',
  ]);
  each('classes as a creation', ['github.create'], ['gh pr create', 'gh pr edit 1', 'gh issue create', 'gh issue edit 1', 'gh label list', 'gh label create x', 'gh gist create f', 'gh gist delete 1', 'gh --repo a/b pr create', 'gh pr --repo a/b create']);
  each('classes as an approval', ['github.approve'], [
    'gh pr merge 1',
    'gh pr ready 1',
    'gh pr close 1',
    'gh pr review 1 --approve',
    'gh pr review 1 -a',
    'gh pr review 1 --request-changes',
    'gh pr review 1 -r -b x',
    'gh pr review 1 --approve=true',
    'gh pr review 1 -ab ok',
    'gh issue delete 1',
    'gh release upload v1 f',
    'gh workflow run x',
    'gh run rerun 1',
    'gh secret set X',
    'gh variable set X',
    'gh repo delete a/b',
    'gh ssh-key add f',
  ]);
  each('classes as a read', ['read'], ['gh pr view 1', 'gh pr diff 1', 'gh pr checks 1', 'gh pr checkout 1', 'gh repo clone a/b', 'gh run watch 1', 'gh release download', 'gh secret list', 'gh variable get X', 'gh gist view 1', 'gh gist list']);
  each('asks for', OPAQUE, ['gh $X', 'gh pr $X', 'gh $X merge', 'gh alias set p x', 'gh extension exec x', 'gh api -X$M repos/a/b', 'gh api repos/a/b -X$M', 'gh api repos/a/b "--method=$M"']);
  each('finds nothing outward', [], ['gh', 'gh pr', 'gh --version', 'gh auth status', 'gh config list', 'gh status', 'gh search prs x', 'gh browse', 'gh completion -s zsh', 'gh help pr', 'gh version', 'gh cache list']);

  each('classes a writing api call as an approval', ['github.approve'], [
    'gh api -X DELETE repos/a/b',
    'gh api --method DELETE repos/a/b',
    'gh api --method=DELETE repos/a/b',
    'gh api -XDELETE repos/a/b',
    'gh api -X "$M" repos/a/b',
    'gh api -X "${M}" repos/a/b',
    'gh api -iX DELETE repos/a/b',
    'gh api -iXDELETE repos/a/b',
    'gh api -X GET -X PUT repos/a/b',
    'gh api repos/a/b -f a=1',
    'gh api repos/a/b -fa=1',
    'gh api repos/a/b -if a=1',
    'gh api repos/a/b -F a=1',
    'gh api repos/a/b --field a=1',
    'gh api repos/a/b --field=a=1',
    'gh api repos/a/b --raw-field=a=1',
    'gh api repos/a/b --input f',
    'gh api repos/a/b --input=f',
    'gh --hostname x.test api repos/a/b --input f',
    'gh api -H a:/comments --jq /comments --hostname /comments --cache /comments -t /comments -p /comments -X PUT repos/a/b',
    'gh api --header a --template b --preview c -q d -X POST repos/a/b/merges',
    'gh api -X POST repos/a/b/comments/x',
    'gh api -X POST',
  ]);
  each('classes a GraphQL mutation as an approval', ['github.approve'], [
    "gh api graphql -f query='mutation { a }'",
    "gh api graphql -f query='MUTATION { a }'",
    "gh api graphql -fquery='mutation { a }'",
    "gh api graphql --raw-field=query='mutation { a }'",
    'gh api graphql -F query=@file',
    'gh api graphql --field=query=@file',
    'gh api graphql -f query="$Q"',
    'gh api graphql -f',
    'gh api graphql --input f',
    'gh api graphql --input=f',
  ]);
  each('classes a reading api call as a read', ['read'], ['gh api repos/a/b', 'gh api -i repos/a/b', 'gh api -X GET repos/a/b -f a=1', 'gh api --method head repos/a/b', 'gh api graphql', "gh api graphql -f query='query { mutations }'"]);
});

describe('shell classifier: network programs', () => {
  each('classes as an HTTP write', ['http.write'], [
    'curl -X POST x.test',
    'curl -X',
    'curl -X "$M" x.test',
    'curl -X "${M}" x.test',
    'curl -sX POST x.test',
    'curl -sXPOST x.test',
    'curl --request POST x.test',
    'curl --request=POST x.test',
    'curl --req POST x.test',
    'curl -d a x.test',
    'curl -F a=b x.test',
    'curl -T f x.test',
    'curl --data a x.test',
    'curl --data-urlencode a x.test',
    'curl --dat a x.test',
    'curl --form a=b x.test',
    'curl --form-string a=b x.test',
    'curl --upload-file f x.test',
    'curl --upload f x.test',
    'curl --json {} x.test',
    'wget --post-data=a x.test',
    'wget --post-file f x.test',
    'wget --body-data=a --method=PUT x.test',
    'wget --body-file=f x.test',
    'wget --method=DELETE x.test',
    'wget --method DELETE x.test',
    'wget --post-d=a x.test',
    'wget --meth=PUT x.test',
  ]);
  each('classes as a read', ['read'], ['curl x.test', 'curl -s -o f x.test', 'curl -X get x.test', 'curl -XHEAD x.test', 'curl --request GET x.test', 'curl --request=HEAD x.test', 'curl --request-target /a x.test', 'curl --compressed x.test', 'wget x.test', 'wget --method=get x.test', 'wget -O f x.test']);
  each('asks for curl options that come from a file', OPAQUE, ['curl -K f', 'curl -sK f x.test', 'curl -Kf x.test', 'curl --config f x.test', 'curl --config=f x.test']);

  it('names the host of the first URL', () => {
    expect(classifyBash('curl -d a https://x.test:8443/p https://y.test'), 'curl write').toEqual([{ classId: 'http.write', audience: 'x.test:8443' }]);
    expect(classifyBash('curl HTTPS://x.test/p'), 'curl read').toEqual([{ classId: 'read', audience: 'x.test' }]);
    expect(classifyBash('wget --post-data=a https://x.test/p'), 'wget write').toEqual([{ classId: 'http.write', audience: 'x.test' }]);
    expect(classifyBash('wget https://x.test/p'), 'wget read').toEqual([{ classId: 'read', audience: 'x.test' }]);
    expect(classifyBash("curl -d a 'https://[x/'"), 'a URL that cannot be read').toEqual([{ classId: 'http.write' }]);
    expect(classifyBash('wget x.test'), 'no scheme').toEqual([{ classId: 'read' }]);
  });

  it('classes the remote shells and names what they reach', () => {
    expect(classifyBash('ssh -v host ls'), 'ssh').toEqual([{ classId: 'remote.shell', audience: 'host' }]);
    expect(classifyBash('sftp host'), 'sftp').toEqual([{ classId: 'remote.shell', audience: 'host' }]);
    expect(classifyBash('mosh host'), 'mosh').toEqual([{ classId: 'remote.shell', audience: 'host' }]);
    expect(classifyBash('scp host:a b'), 'scp').toEqual([{ classId: 'remote.shell', audience: 'host:a' }]);
    expect(classifyBash('ssh'), 'ssh without a host').toEqual([{ classId: 'remote.shell', audience: '' }]);
    expect(classifyBash('git send-email x'), 'send-email').toEqual([{ classId: 'remote.shell', audience: 'email' }]);
    expect(classifyBash('rsync -a d/ me@host:/srv'), 'rsync').toEqual([{ classId: 'remote.shell', audience: 'me@host:/srv' }]);
    expect(classifyBash('rsync rsync://host/m d'), 'rsync URL').toEqual([{ classId: 'remote.shell', audience: 'rsync://host/m' }]);
  });
  each('classes as remote', ['remote.shell'], ['rsync -a d/ host::module', 'rsync -a d/ "$HOST:/srv"', 'rsync -a d/ ${HOST}:/srv', 'rsync -a d/ "$(cat host):/srv"']);
  each('finds nothing outward', [], ['rsync -a a/ b/', 'rsync -a --exclude=a:b a/ b/', 'rsync ./a:b c', 'rsync']);
});

describe('shell classifier: publishing', () => {
  each('classes as publishing', ['package.publish'], [
    'npm publish',
    'pnpm publish',
    'yarn publish',
    'yarn npm publish',
    'cargo publish',
    'twine upload dist/x',
    'uv publish',
    'poetry publish',
    'gem push x.gem',
    'docker push a/b',
    'docker image push a/b',
    'mvn deploy',
    'mvn -B -ntp -DskipTests -Prelease -s settings.xml clean deploy',
    'mvn deploy:deploy-file',
    './mvnw deploy',
    'gradle publish',
    './gradlew :lib:publish',
    './gradlew clean build test jar sources javadoc publish',
    'pnpm --filter a --filter b --tag x publish',
  ]);
  each('finds nothing outward', [], ['./gradlew :lib:publishToMavenLocal', 'npm install', 'npm run publisher', 'cargo build', 'docker pull a/b', 'docker build .', 'mvn install', 'mvn -Ddeploy=x install', './gradlew :publish-tools:build', 'gem install push-x', 'twine check x', 'yarn', 'publish', 'npm $X']);
});

describe('shell classifier: long input', () => {
  it('asks for parentheses nested deeper than it reads, without trying each pair to the end', () => {
    const start = cpuMilliseconds();
    expect(classes(`${'('.repeat(30_000)}a${' )'.repeat(30_000)}`), 'deep subshells').toEqual(OPAQUE);
    expect(classes(`${'('.repeat(50)}git push${' )'.repeat(50)}`), 'fifty subshells').toEqual(PUSH);
    expect(cpuMilliseconds() - start, 'milliseconds of processor time for both').toBeLessThan(8_000);
  });

  it('reads a flag of a hundred thousand letters without falling behind', () => {
    const start = cpuMilliseconds();
    expect(classes(`bash -${'c'.repeat(90_000)}1 x`), 'shell flag').toEqual([]);
    expect(classes(`git push -${'f'.repeat(90_000)}1`), 'push flag').toEqual(PUSH);
    expect(cpuMilliseconds() - start, 'milliseconds of processor time for both').toBeLessThan(8_000);
  });
});


/** Asks also in a profile that allows unreadable commands. */
const UNFINISHED = { classId: 'shell.opaque', reason: 'command too long or nested too deeply for the gate to read to its end', hard: true };
const DISPUTED = { classId: 'shell.opaque', reason: 'comment in a substitution that shells end in different places', hard: true };
const DISPUTED_EXPANSION = { classId: 'shell.opaque', reason: 'expansion that shells end in different places', hard: true };

describe('shell classifier: unexpected parser errors', () => {
  it('returns an opaque command when parsing throws an ordinary error', () => {
    const spy = vi.spyOn(parser, 'parseShell').mockImplementationOnce(() => { throw new Error('parser failed'); });
    try {
      expect(classifyBash('git status')).toEqual([UNFINISHED]);
    } finally {
      spy.mockRestore();
    }
    expect(classifyBash('git status')).toEqual([]);
  });

  it('returns an opaque command when the classes throw an ordinary error', () => {
    const spy = vi.spyOn(parser, 'startsAlwaysBlock').mockImplementation(() => { throw new Error('classifier failed'); });
    try {
      expect(classifyBash('git status')).toEqual([UNFINISHED]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('shell classifier: missing Git settings', () => {
  it.each(['git -c', 'git --config-env'])('names the unreadable Git setting: %s', (command) => {
    expect(classifyBash(command)).toEqual([{ classId: 'shell.opaque', reason: 'a git alias set on the command line' }]);
  });
});


describe('shell conditions and option values', () => {
  each('recognizes publishing behind options and subcommands', ['package.publish'], [
    'cargo workspaces publish', 'cargo --color always publish', 'cargo -Z x publish',
    'cargo -C dir publish', 'cargo $FLAGS publish', 'uv --color never publish', 'uv --cache-dir d publish',
    'poetry --directory d publish', 'gem --config-file cfg push', 'twine --repository test upload dist/*',
    'npm stage publish pkg', 'pnpm changeset publish', 'yarn changeset publish', 'yarn lerna publish',
  ]);
  each('keeps local publisher operations quiet', [], [
    'cargo search publish', 'cargo test publish', 'uv run echo publish', 'poetry run echo publish',
    'gem list push', 'twine check upload',
  ]);
  each('reads literal and named-variable conditions without a question', [], [
    '[ -f a ] && echo yes', '[ -d node_modules ] || npm ci', '[ -n "$X" ]', '[ "$X" = y ]',
    '[ "$X" != y ]', '[ 2 -gt 1 ]', '[ -r a -a -w a ]', '[ ! -e a ]',
    'if [[ -n "$X" ]]; then echo a; fi', 'until [ -f x ]; do sleep 1; done',
    'while [[ ! -f x ]]; do sleep 1; done', '[[ a == a* ]]', '[[ a < b ]]',
    '[[ a > b ]]', '[[ -f a && ( -r a || -w a ) ]]', '[[ a =~ ^(a|b)$ ]]',
    '[[ "x]]" = "x]]" ]]', 'if [[ -n a ]] echo yes',
  ]);
  each('classifies commands after a double bracket condition', PUSH, [
    '[[ a < b ]] && git push', '[[ a > b ]] git push',
  ]);
  each('asks for an unfinished double bracket condition', OPAQUE, ['[[ -n a', '[[ -n a ]']);
  each('allows shell syntax checks through input wrappers', [], [
    "find . -name '*.sh' | xargs -n1 bash -n", "git ls-files '*.sh' | xargs bash -n",
    'ls *.sh | xargs -I{} bash -n {}', 'bash -n "$f"', 'bash -vn "$f"',
  ]);
  each('does not treat interactive or disabled syntax checking as a syntax check', OPAQUE, [
    'bash -ni "$f"', 'bash -n +n "$f"', 'bash -n -i "$f"',
    'bash -n +o noexec "$f"',
  ]);
  each('does not read curl option values as options', ['read'], [
    'curl -H"Key: v" https://x.test', 'curl -HKeep:1 https://x.test', 'curl -HK:v https://x.test',
    'curl -bKEY=v https://x.test', 'curl -oK.txt https://x.test', 'curl -o/dev/null https://x.test',
    "curl -w'%{http_code}' https://x.test", 'curl -AFirefox https://x.test',
    'curl -H -K https://x.test', 'curl --header -K https://x.test', 'curl -soK.txt https://x.test',
    'curl -s "https://x.test/?n=${#A[@]}"',
  ]);
  each('finds curl config options in clusters', OPAQUE, ['curl -sK cfg https://x.test', 'curl -K -']);
  each('asks when expansions can supply option words', OPAQUE, [
    'get() { curl -s "$URL" "${@:2}"; }', 'curl $*', 'curl ${*}', 'curl ${ARGS[*]}',
    'curl ${BODY:+-d "$BODY"}', 'curl ${BODY+-d}', 'curl "${BODY:+-d}"',
  ]);
  each('keeps quoted scalar expansions quiet', ['read'], ['curl "$*"', 'curl "${*}"', 'curl "${ARGS[*]}"']);
  each('recognizes versioned Python module publishers', ['package.publish'], [
    'python3.12 -m twine upload dist/*', 'python2 -m twine upload dist/*',
  ]);
  each('reads rebase exec clusters', PUSH, ["git rebase -ix 'git push' main", "git rebase -ix'git push' main"]);
  each('recognizes expanded curl write options', ['http.write'], [
    'curl --expand-data content https://x.test', 'curl --expand-json content https://x.test',
  ]);
  each('reads API paths with variables', ['read'], [
    'gh api "repos/$OWNER/$REPO/pulls/$PR/comments"', 'gh api repos/$REPO/pulls',
    'gh --repo a/b api repos/$REPO/pulls',
  ]);
  each('classifies API writes after paths with variables', ['github.comment'], [
    'gh api "repos/$OWNER/$REPO/pulls/$PR/comments" -f body=hello',
  ]);
});

it.each(['DELETE', 'POST'])('reads the method after curl --head: %s', (method) => {
  expect(classifyBash(`curl --head -X ${method} https://api.example.com/x`)).toContainEqual(expect.objectContaining({ classId: 'http.write' }));
});
it.each(['-oextendedglob', '-onoglob', '-n -o exec', '-no exec', '-n -O exec', '-n +o exec'])('reads shell strings after named options: %s', (flags) => {
  expect(classifyBash(`zsh ${flags} -c 'git push origin main'`)).toContainEqual(expect.objectContaining({ classId: 'git.push' }));
});
it('leaves a bash script syntax check quiet', () => {
  expect(classifyBash('bash -n x.sh')).toEqual([]);
});

describe('shell classifier: a command that is not read to its end', () => {
  const quoted = (line: string): string => `"${line.replace(/[\\"$`]/g, '\\$&')}"`;
  const nest = (inner: string, levels: number, wrap: (line: string) => string): string => Array.from({ length: levels }).reduce<string>((line) => wrap(quoted(line)), inner);
  const shell = (line: string): string => `sh -c ${line}`;

  it.each([
    ['longer than the parser reads', `echo ${'a '.repeat(50_000)}; echo "$(git push)"`],
    ['more shells in each other', nest('git push', 6, shell)],
    ['more wrappers in each other', `${'xargs '.repeat(6)}git push`],
    ['a guessed line with more shells in each other', `npx --foo pkg ${quoted(nest('git push', 5, shell))}`],
    ['more substitutions in each other', `${'echo "$('.repeat(13)}git push${')"'.repeat(13)}`],
    ['more nested lines than a call has room for', `${nest('echo a;'.repeat(800), 4, (line) => `npm exec --foo ${line} -- ${line}`)}; sh -c 'git push'`],
  ])('asks with the limit as the reason: %s', (_, command) => {
    expect(classifyBash(command)).toEqual([UNFINISHED]);
  });

  it('names the actions around the limit and no second unreadable command', () => {
    expect(classifyBash(`ssh a; ${nest('git push', 6, shell)}; arr=(a b); npm publish`)).toEqual([UNFINISHED, { classId: 'remote.shell', audience: 'a' }, { classId: 'package.publish' }]);
  });

  it('reads a line that stands too deep in one place where it stands higher', () => {
    expect(classes(`${nest('git push', 5, shell)}; sh -c "git push"`)).toEqual(['shell.opaque', 'git.push']);
  });

  it('keeps the limit of one call out of the next', () => {
    classifyBash(nest('git push', 6, shell));
    expect(classifyBash('git status'), 'a readable command').toEqual([]);
    expect(classifyBash('arr=(a b)'), 'an unreadable command').toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }]);
  });

  it('asks when the independent reading stops with an error', () => {
    const parse = vi.spyOn(parser, 'parseShell').mockReturnValue([]);
    const block = vi.spyOn(parser, 'startsAlwaysBlock').mockImplementation(() => { throw new RangeError('too many'); });
    try {
      expect(classifyBash('(ls)')).toEqual([UNFINISHED]);
    } finally {
      parse.mockRestore();
      block.mockRestore();
    }
  });

  it('reads a line once that a package runner names several times', () => {
    const line = `${'echo a;'.repeat(800)}arr=(a b)`;
    const command = nest(line, 4, (inner) => `npm exec --foo ${inner} -- ${inner}; arr=(a b)`);
    expect(new Set(classifyBash(`${command}; sh -c 'git push'`).map((hit) => hit.classId)), 'the push behind it is found').toEqual(new Set(['shell.opaque', 'git.push']));
    expect(classifyBash(`${command}; sh -c 'git push'`), 'no limit is reached').not.toContainEqual(UNFINISHED);
  });
});

each('refuses compound syntax it cannot place', OPAQUE, [
  'echo "$(case a in (a) true;; b) git push;; esac)"',
  'echo "$( (case a in a) true;; esac); git push )"',
  'case "$1" in a|b) echo a;; c) echo b;; esac',
]);

each('keeps the conservative plain reading of condition text', ['git.push', 'shell.opaque'], [
  'if [[ -n a ]] git push', 'if [[ -n a ]] { git push; }', '[[ "$(git push)" = x ]]',
]);

each('classifies a command after a single bracket test', PUSH, ['[ -n "$x" ] && git push']);

it('joins double-quoted continuations when only the independent reading supplies a command', () => {
  const spy = vi.spyOn(parser, 'parseShell').mockReturnValueOnce([]);
  try {
    expect(classifyBash('echo "["; "gi\\\nt" push').map((hit) => hit.classId)).toContain('git.push');
  } finally {
    spy.mockRestore();
  }
});

describe('shell classifier: words that not every shell reads the same way', () => {
  each('reads the word behind coproc as a program too', ['remote.shell'], ['coproc ssh done reboot', 'coproc ssh ! reboot', 'coproc ssh { ls; }', 'coproc ssh coproc uptime']);
  each('reads the word behind coproc as a name too', PUSH, ['coproc P { git push; }', 'coproc P ! git push', 'coproc ssh-agent { git push; }']);
  it('finds the publishing and writing commands behind coproc', () => {
    expect(classes('coproc npm ! publish'), 'npm').toEqual(['package.publish']);
    expect(classes('coproc curl ! -d @f https://x.test'), 'curl').toEqual(['http.write']);
    expect(classes('coproc ssh { git push; }'), 'both readings').toEqual(['remote.shell', 'git.push']);
  });
  each('leaves a coprocess of a local command quiet', [], ['coproc tail -f app.log', 'coproc P { tail -f app.log; }', 'coproc P while read -r line; do echo "$line"; done']);

  it('reads a long chain of coproc words without falling behind', () => {
    const start = cpuMilliseconds();
    for (const chain of ['coproc '.repeat(9_000), 'coproc env '.repeat(9_000), 'coproc a ! '.repeat(9_000)]) expect(new Set(classes(`${chain}git push`)), chain.slice(0, 22)).toEqual(new Set(OPAQUE));
    expect(cpuMilliseconds() - start, 'milliseconds of processor time for all').toBeLessThan(8_000);
  });

  it('reads command lines nested in package runners up to a fixed length', () => {
    const quoted = (line: string): string => `"${line.replace(/[\\"$`]/g, '\\$&')}"`;
    const nest = (inner: string, levels: number, wrap: (line: string) => string): string => Array.from({ length: levels }).reduce<string>((line) => wrap(quoted(line)), inner);
    const start = cpuMilliseconds();
    expect(classes(nest(`${'git push;'.repeat(30)}ls; arr=(a b)`, 5, (line) => `npm exec --foo ${line} ${line} -- ${line}; arr=(a b)`)), 'unreadable at each level').toEqual(OPAQUE);
    expect(classes(nest(`${'git push;'.repeat(300)}ls; echo '`, 5, (line) => `npm exec --foo ${line} -- ${line}; echo '`)), 'unclosed quote at each level').toEqual(['shell.opaque', 'git.push']);
    expect(cpuMilliseconds() - start, 'milliseconds of processor time for both').toBeLessThan(8_000);
    expect(classes(`${nest('echo a;'.repeat(9_000), 3, (line) => `npm exec --foo ${line} -- ${line}`)}; sh -c 'ssh a'`), 'a long command has no more room for nested lines').toEqual(OPAQUE);
    expect(new Set(classes(nest(`ssh ${'a'.repeat(11_000)}`, 3, (line) => `npm exec --foo ${line} -- ${line}`))), 'a part that is not read asks').toEqual(new Set(['shell.opaque', 'remote.shell']));
    expect(new Set(classes(nest('ssh a;'.repeat(1_800), 2, (line) => `npm exec --foo ${line} ${line} -- ${line}`))), 'more actions than a call takes arguments').toEqual(new Set(['remote.shell']));
    expect(new Set(classes(`git rebase -x ${quoted(nest('ssh a;'.repeat(1_500), 2, (line) => `npm exec --foo ${line} ${line} -- ${line}`))}`)), 'the same behind a rebase').toEqual(new Set(['remote.shell']));
    expect(new Set(classes(nest('git push', 4, (line) => `npm exec --foo ${line} ${line} -- ${line}`))), 'a short line is read whole').toEqual(new Set(PUSH));
  });

  each('asks for a guessed command line of a package runner that the parser stops in', OPAQUE, ["npx --foo pkg 'arr=(a b); >f git push'", "npx --foo pkg 'a (b)'"]);
  each('leaves a guessed command with an unknown word quiet', [], ['npx --foo pkg "$x y"', 'npx --foo pkg $x']);
  each('leaves a place without a command below the deepest level quiet', [], ['git bisect run npx --foo npx npx --foo pkg python -m']);

  each('asks for a program called always in front of a compound command', OPAQUE, [
    'always [[ a || >f git push origin main || echo ]]', 'always (( a || >f git push origin main || echo ))', 'always ! [[ a || >f git push origin main || echo ]]',
  ]);
  each('reads the block behind always', PUSH, ['{ echo a; } always { git push; }', '{ echo a; } always { [[ -f x || -f y ]] && git push; }']);
  each('takes always without a brace in front of it for a program', [], ['always git push', 'echo a; always git push', '{ echo a; }; always git push']);
});

describe('shell classifier: a substitution that starts with two parentheses', () => {
  each('asks when a comment or a here-document can move its end', OPAQUE, [
    'echo "$((ls) # x\n)"', 'echo $(\\\n(ls) # x\n)', 'cat <<E\n$((ls) # x\n)\nE',
  ]);
  each('names the push behind a parenthesis in a comment', ['shell.opaque', 'git.push'], [
    'echo $((ls) # ); git push origin main\n)', 'cat <((ls) # ); git push origin main\n)', 'tee >((ls) # ); git push origin main\n)', 'echo $(\\\n(ls) # ); git push origin main\n)',
    'echo $\\\n((ls) # ); git push origin main\n)', 'echo $((ls) # (x) ); git push origin main\n)', 'echo $((ls) # it\'s ( \' ); git push origin main\n)',
    'echo $((ls) # it\'s\n); git push origin main', 'echo `echo $((ls) # ); git push origin main\n)`',
  ]);
  each('leaves an action out that stands in a comment only', OPAQUE, [
    'echo $((ls) # first; git push origin main\n)', 'echo $((ls) # x\n) # then; git push origin main', 'echo $((ls) # ) # then; git push origin main\n)', 'arr=(a b) # ); git push origin main', '$((ls) | #; git push origin main',
    'echo $((ls) # (x); git push origin main\n)',
  ]);
  each('reads a comment of another substitution as a comment', [], ['echo $( (ls) # ); git push origin main\n)', '((ls) # ); git push origin main\n)']);
  it('asks for a comment in it whatever the profile says of unreadable commands, since shells pair the parentheses in it differently', () => {
    expect(classifyBash('echo $((ls) # ); git push origin main\n)'), 'with the push that the reading finds').toEqual([DISPUTED, { classId: 'git.push', audience: 'origin main' }]);
    for (const comment of ['`(` )', "$'\\'(' )", '"${x:-"("}" )']) expect(classifyBash(`echo $((ls) # ${comment}; git push origin main`), comment).toEqual([DISPUTED]);
    expect(classifyBash(`echo $((ls) # ); echo ${'a '.repeat(60_000)}`), 'beside a limit').toEqual([UNFINISHED]);
    expect(classifyBash('arr=(a b); echo $((1 + 2)) # ); ls'), 'a comment behind its end').toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }]);
    expect(classifyBash('arr=(a b); echo $(( ${#arr[@]} + 1 ))'), 'a number sign inside a word').toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }]);
  });
  it('keeps the comment of one call out of the next', () => {
    classifyBash('echo $((ls) # x\n)');
    expect(classifyBash('arr=(a b)')).toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }]);
  });
  each('names the push on the line that bash can run', ['shell.opaque', 'git.push'], ['echo $((ls) | cat <<E\n); git push origin main\nE\n)', 'echo $((ls) && cat <<E\n)\ngit push origin main\nE\n)']);
  it.each([
    'echo $((1 + ${x#))} # )); git push origin main', 'echo $((${x:)))} # )); git push origin main', 'echo $((1 + ${x#\\}))} # )); git push origin main',
    'echo $(( ( ${x#)} )) # )); git push origin main', 'echo $((1 + ${x#$(echo }) ))} # )); git push origin main', 'echo ${x%%{*} # }; git push origin main', '((1 + ${x#))} # )); git push origin main',
    'echo $[1 + ${x#]} # ]; git push origin main', 'echo "$[1 + ${x#]} # ]"', 'echo $[1 + $(ls # [\n) # ]; git push origin main # ]', 'echo $[1 + `ls # [` # ]; git push origin main # ]',
    'echo ${y:-$[ } # ]}; git push origin main', 'echo "$[1 + " # ]"; git push origin main', 'echo "$["\n>f git push origin main', '((echo ${x%(}) | cat)\n# ; git push origin main',
  ])('asks for an expansion that shells end in different places, whatever the profile says of unreadable commands: %j', (command) => {
    expect(classifyBash(command)).toEqual([DISPUTED_EXPANSION]);
  });
  it('leaves the answer for a quote in nested subshells to the mode of unreadable commands', () => {
    expect(classifyBash('((echo "a"); ls)')).toEqual([{ classId: 'shell.opaque', reason: 'command the gate cannot read' }]);
  });
  each('leaves a parameter expansion with a brace quiet when every shell ends it there', [], ['echo ${x%%{*}', 'echo ${x%%{*} # name', 'echo ${x:-{}} # {}', 'echo "${x%%{*}" # {}', 'echo x.test/${x:-{a,b}} # }']);
  each('leaves bracket arithmetic with whole expansions quiet', [], ['echo $[ ${JOBS:-$(nproc)} / 2 ]', 'echo "$[ ${#arr[@]} - 1 ]" # last', 'echo $[ ${x//[^0-9]/} + 1 ]', 'echo ${x:$[n + 1]:2} # part', 'echo "\\$[ "']);
  each('leaves arithmetic with a whole parameter expansion quiet', [], ['echo $(( ${JOBS:-$(nproc)} / 2 ))', 'echo $(( ${#a} + ${b:-1} ))', 'echo $(( ${a:-${b}} + (1) ))', 'echo "$(( ${a:-(1)} ))"']);
  each('leaves arithmetic and other nested subshells quiet', [], [
    'echo $((1 << 2))', 'echo $((16#ff))', 'echo $(( (1 << 2) + 1 ))', 'cat <<E\n$((1 << 2))\nE', 'cat <<E\n$(( (1 << 2) + 1 ))\nE', 'echo "${x:-$((1 << 2))}"',
    'echo $((ls) | wc -l)', 'echo $((echo a; echo b) | wc -l)', 'echo $( (ls) # x\n)', 'echo $((ls) | wc -l) # x',
  ]);
});
