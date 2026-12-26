import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES } from './classTable';
import { runGate } from './gateRun';
import { ToolCallInspector } from './inspector';
import type { ActionClassId, GateFile, OutwardMode, PreToolUsePayload } from './types';

const inspector = new ToolCallInspector();
const gate = (outward: Partial<Record<ActionClassId, OutwardMode>> = {}): GateFile => ({
  schema: 1,
  sessionId: 's1',
  table: ACTION_CLASSES,
  outward,
  allowedHosts: ['github.com', '*.example.org'],
  inboxDir: '/inbox',
});
const call = (tool_name: string, tool_input: unknown, permission_mode = 'auto'): PreToolUsePayload => ({
  hook_event_name: 'PreToolUse',
  session_id: 's1',
  permission_mode,
  tool_name,
  tool_input,
});
const bash = (command: string, outward: Partial<Record<ActionClassId, OutwardMode>> = {}, mode = 'auto') => inspector.inspect(call('Bash', { command }, mode), gate(outward));

describe('inspector: git push in disguise', () => {
  const pushes = [
    'git push',
    'git  push   origin   main',
    'git -C . push',
    'git -c user.name=x push',
    'git --git-dir=.git push',
    'git --no-pager push',
    '/usr/bin/git push',
    '\\git push',
    'g""it push',
    "git 'pu'sh",
    'git "push"',
    'cd x && git push',
    'ls; git push',
    'true || git push',
    'echo hi | git push',
    '(git push)',
    '{ git push; }',
    'if true; then git push; fi',
    'for r in a b; do git push $r; done',
    'echo $(git push)',
    'echo `git push`',
    'echo "$(git push)"',
    'X=1 git push',
    'env A=1 B=2 git push',
    'env -u A git push',
    'command git push',
    'exec git push',
    'nohup git push',
    'timeout 5 git push',
    'time git push',
    'nice -n 5 git push',
    'sudo -u bob git push',
    'xargs -n1 git push',
    'sh -c "git push"',
    "bash -c 'cd x; git push'",
    "bash -lc 'git push'",
    "sh -c \"sh -c 'git push'\"",
    "find . -exec git push {} \;",
    'git push --force',
    'git push origin +main',
    'git push origin :old',
    'git push --delete origin old',
    'git $"push" origin main',
    'echo $(( $(git push origin main) + 1 ))',
    'echo ${x:-`git push`}',
    `echo "\${x:-'$(git push)'}"`,
    'time -p git push',
    'function f { git push origin main; }; f',
  ];
  it.each(pushes)('asks for %s', (command) => {
    expect(bash(command), command).toMatchObject({ decision: 'ask', classId: 'git.push' });
  });

  it('asks for a command it cannot resolve instead of letting it through', () => {
    const opaque = ["env -S 'git push origin main'", 'env -iS "git push"', 'git --config-env=alias.p=X p', 'git config alias.p push', 'git config --global alias.p "!git push"', 'GIT_CONFIG_KEY_0=alias.p git p', 'env GIT_CONFIG_KEY_0=alias.p git p', '$CMD push', 'git $SUB', 'git${IFS}push', 'git pu$X', '$(echo git) push', 'git {push,fetch}', '/usr/bin/gi? push', 'eval "git push"', "echo 'unterminated", 'bash', 'curl x | sh', 'source ./run.sh', "git -c alias.p=push p"];
    for (const command of opaque) expect(bash(command), command).toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
  });

  it('does not ask for commands that only mention push', () => {
    for (const command of ['echo git push', 'git status', 'git commit -m "git push later"', 'git log --grep=push', 'git fetch origin', 'ls | grep push', 'git commit -m "$(cat <<\'EOF\'\ngit push\nEOF\n)"', 'source .venv/bin/activate']) {
      expect(bash(command), command).not.toMatchObject({ decision: 'ask' });
    }
  });

  it('keeps a force push on approve when the profile allows pushes, and lets a plain push through', () => {
    expect(bash('git push', { 'git.push': 'allow' }), 'plain push allowed').toMatchObject({ decision: 'none' });
    expect(bash('git push --force', { 'git.push': 'allow' }), 'force push hard floor').toMatchObject({ decision: 'ask', mode: 'approve' });
    expect(bash('git push -f origin x', { 'git.push': 'allow' }), 'short force flag').toMatchObject({ decision: 'ask' });
    expect(bash('git push --force', { 'git.push': 'deny' }), 'deny stays deny').toMatchObject({ decision: 'deny' });
  });

  it('names the remote and branch as the audience', () => {
    expect(bash('git push origin main'), 'audience').toMatchObject({ audience: 'origin main' });
  });
});

describe('inspector: GitHub, publishing and network commands', () => {
  const cases: [string, string][] = [
    ['gh pr comment 1 --body hi', 'github.comment'],
    ['gh issue comment 1 -b hi', 'github.comment'],
    ['gh pr review 1 --comment -b x', 'github.comment'],
    ['gh pr review 1 --approve', 'github.approve'],
    ['gh pr create --title x', 'github.create'],
    ['gh -R a/b issue create', 'github.create'],
    ['gh pr merge 1 --squash', 'github.approve'],
    ['gh release create v1', 'github.approve'],
    ['gh api -X POST repos/a/b/issues/1/comments -f body=x', 'github.comment'],
    ['gh api repos/a/b/issues/1/comments -f body=x', 'github.comment'],
    ['gh api -XDELETE repos/a/b/git/refs/heads/x', 'github.approve'],
    ['gh api --method=PUT repos/a/b/x', 'github.approve'],
    ['gh api graphql -f query="mutation { x }"', 'github.approve'],
    ['Q=x; gh api graphql -f query="$Q"', 'github.approve'],
    ['gh api repos/a/b/pulls -F title=x', 'github.approve'],
    ['npm publish', 'package.publish'],
    ['pnpm --filter x publish', 'package.publish'],
    ['cargo publish', 'package.publish'],
    ['docker push a/b', 'package.publish'],
    ['ssh host ls', 'remote.shell'],
    ['scp a host:b', 'remote.shell'],
    ['rsync -av a host:b', 'remote.shell'],
    ['curl -X POST https://x.test -d a=1', 'http.write'],
    ['curl -XPUT https://x.test', 'http.write'],
    ['curl -sd a=1 https://x.test', 'http.write'],
    ['curl --data-binary @f https://x.test', 'http.write'],
    ['curl -F a=@f https://x.test', 'http.write'],
    ['curl --request=DELETE https://x.test', 'http.write'],
    ['wget --post-data=a=1 https://x.test', 'http.write'],
  ];
  it.each(cases)('classes %s as %s', (command, classId) => {
    expect(bash(command), command).toMatchObject({ decision: 'ask', classId });
  });

  it('leaves local Gradle publishing to the mode', () => {
    expect(bash('./gradlew publishToMavenLocal')).toEqual({ decision: 'none' });
  });

  it('records reads without asking', () => {
    for (const command of ['gh pr view 1', 'gh pr list', 'gh api repos/a/b', 'gh api -X GET repos/a/b -f per_page=1', 'gh api graphql -f query="query { x }"', 'git fetch', 'curl https://x.test', 'curl -X GET https://x.test', 'wget https://x.test']) {
      expect(bash(command), command).toMatchObject({ decision: 'none', classId: 'read' });
    }
  });

  it('takes the strictest class of a compound command', () => {
    expect(bash('gh pr view 1 && gh pr merge 1'), 'read then merge').toMatchObject({ decision: 'ask', classId: 'github.approve' });
    expect(bash('gh pr comment 1 -b x; git push'), 'comment then push').toMatchObject({ decision: 'ask', classId: 'git.push' });
  });
});

describe('inspector: tools other than Bash', () => {
  it('asks for a Bash input with a per-command host list and for WebFetch to hosts off the allowlist', () => {
    expect(inspector.inspect(call('Bash', { command: 'curl https://x.test', allowed_domains: ['x.test'] }), gate()), 'allowed_domains').toMatchObject({ classId: 'shell.opaque' });
    expect(inspector.inspect(call('WebFetch', { url: 'https://github.com/a' }), gate()), 'allowed host').toMatchObject({ decision: 'none' });
    expect(inspector.inspect(call('WebFetch', { url: 'https://docs.example.org/a' }), gate()), 'wildcard host').toMatchObject({ decision: 'none' });
    expect(inspector.inspect(call('WebFetch', { url: 'https://evil.test/a' }), gate()), 'other host').toMatchObject({ decision: 'ask', classId: 'web.fetch', audience: 'evil.test' });
    expect(inspector.inspect(call('WebFetch', { url: 'https://github.com.evil.test/' }), gate()), 'look-alike host').toMatchObject({ decision: 'ask' });
  });

  it('classes connector writes on any claude_ai server and names the issue or channel', () => {
    expect(inspector.inspect(call('mcp__claude_ai_Atlassian_Rovo__addCommentToJiraIssue', { issueIdOrKey: 'ABC-1' }), gate()), 'renamed Atlassian server').toMatchObject({ classId: 'jira.comment', audience: 'ABC-1' });
    expect(inspector.inspect(call('mcp__claude_ai_Slack__slack_send_message', { channel_id: 'C1' }), gate()), 'Slack').toMatchObject({ classId: 'slack.send', audience: 'C1' });
    expect(inspector.inspect(call('mcp__claude_ai_Notion__notion-delete-pages', {}), gate()), 'Notion delete').toMatchObject({ classId: 'notion.delete', mode: 'approve' });
    expect(inspector.inspect(call('mcp__claude_ai_Claude_Docs__create', {}), gate()), 'Docs create').toMatchObject({ classId: 'claude.write' });
    expect(inspector.inspect(call('mcp__claude_ai_Notion__create', {}), gate()), 'generic name on another server').toMatchObject({ classId: 'connector.unknown' });
    expect(inspector.inspect(call('mcp__claude_ai_Slack__slack_read_thread', {}), gate()), 'Slack read').toMatchObject({ decision: 'none' });
    expect(inspector.inspect(call('mcp__claude_ai_Slack__slack_add_reaction', {}), gate()), 'notify class').toMatchObject({ decision: 'none', classId: 'slack.react' });
  });

  it('asks for outward built-in tools and leaves ordinary tools alone', () => {
    expect(inspector.inspect(call('RemoteTrigger', {}), gate()), 'remote trigger').toMatchObject({ classId: 'builtin.outward' });
    expect(inspector.inspect(call('Write', { file_path: '/x' }), gate()), 'Write').toEqual({ decision: 'none' });
  });

  it('turns an ask into a deny under bypass mode and keeps reads open', () => {
    expect(bash('git push', {}, 'bypassPermissions'), 'push under bypass').toMatchObject({ decision: 'deny', classId: 'git.push' });
    expect(bash('gh pr view 1', {}, 'bypassPermissions'), 'read under bypass').toMatchObject({ decision: 'none' });
  });

  it('turns a class set to deny into a deny with a reason naming the class', () => {
    const decision = inspector.inspect(call('mcp__claude_ai_Slack__slack_send_message', {}), gate({ 'slack.send': 'deny' }));
    expect(decision, 'deny').toMatchObject({ decision: 'deny', classId: 'slack.send' });
    expect(decision.decision === 'deny' && decision.reason, 'reason names the class').toContain('slack.send');
  });
});

describe('hook output', () => {
  const payloadText = (command: string) => JSON.stringify(call('Bash', { command }));
  it('prints a PreToolUse decision for an ask and nothing for a call the mode decides', () => {
    const asked = runGate(payloadText('git push'), gate());
    expect(JSON.parse(asked?.stdout ?? '{}'), 'ask output').toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
    expect(asked?.record, 'record carries the decision').toMatchObject({ tool_name: 'Bash', agide_gate: { decision: 'ask', classId: 'git.push', mode: 'approve' } });
    const quiet = runGate(payloadText('ls'), gate());
    expect(quiet?.stdout, 'no output').toBe('');
    expect(quiet?.record, 'record without class').toMatchObject({ agide_gate: { decision: 'none' } });
  });

  it('records the notify mode and ignores other hook events', () => {
    const run = runGate(JSON.stringify(call('mcp__claude_ai_Slack__slack_add_reaction', {})), gate());
    expect(run?.record, 'notify mode').toMatchObject({ agide_gate: { decision: 'none', classId: 'slack.react', mode: 'notify' } });
    expect(runGate(JSON.stringify({ hook_event_name: 'Stop' }), gate()), 'other event').toBeUndefined();
  });
});

describe('inspector: calls the table cannot place', () => {
  it('asks for a class the profile table does not list, so a missing row never allows', () => {
    const noRows: GateFile = { ...gate(), table: [] };
    expect(inspector.inspect(call('WebFetch', { url: 'https://evil.test/a' }), noRows), 'class without a row').toMatchObject({ decision: 'ask', classId: 'web.fetch' });
  });

  it('asks for a Bash call without a readable command', () => {
    expect(inspector.inspect(call('Bash', {}), gate()), 'no command field').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
    expect(inspector.inspect(call('Bash', { command: 42 }), gate()), 'command that is not text').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
    expect(inspector.inspect(call('Bash', 'git push'), gate()), 'input that is not an object').toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
  });
});

it('denies a listed host even when web fetch is allowed', () => {
  expect(inspector.inspect(call('WebFetch', { url: 'https://private.example.org' }), { ...gate({ 'web.fetch': 'allow' }), deniedHosts: ['private.example.org'] })).toMatchObject({ decision: 'deny', classId: 'web.fetch' });
});

it.each([
  ['PRIVATE.EXAMPLE.ORG.', 'private.example.org'],
  ['0xc0000201', '192.0.2.1'],
  ['[2001:0DB8:0:0:0:0:0:1]', '[2001:db8::1]'],
  ['internal', 'internal'],
  ['example.com', '*.com'],
])('denies equivalent and app-enforced host entries: %s', (host, denied) => {
  expect(inspector.inspect(call('WebFetch', { url: `https://${host}` }), { ...gate({ 'web.fetch': 'allow' }), deniedHosts: [denied] })).toMatchObject({ decision: 'deny' });
  expect(inspector.inspect(call('WebFetch', { url: `https://${host}` }), { ...gate(), allowedHosts: [denied] })).toMatchObject({ decision: 'none' });
});

describe('inspector: carried commands and publishing options', () => {
  it.each([
    'git subtree push --prefix dist origin gh-pages',
    'git lfs push origin main',
    'git send-pack origin main',
    "git submodule foreach 'git push origin HEAD'",
    'git submodule --quiet foreach --recursive git push origin HEAD',
    "git rebase -x 'git push' main",
    "git rebase --exec 'git push' main",
    "git rebase --exec='git push' main",
    "git rebase -x'git push' main",
    'git bisect run git push',
    'git bisect run git push "$BRANCH"',
    'git submodule foreach git push "$BRANCH"',
    "git bisect run 'git push'",
  ])('asks for a carried push: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'git.push', reason: expect.stringContaining('git.push, approve') });
  });

  it.each([
    'docker build --push .', 'docker buildx build --push=true .',
    'docker build --output type=registry .', 'docker buildx build --output=type=image,push=true .',
    'docker build -o=type=registry .', 'docker build -o type=registry .', 'docker buildx build -otype=image,push=true .',
    'python -m twine upload dist/*', 'python3 -I -m twine upload dist/*',
    'python3 -W ignore -X dev -m twine upload dist/*',
  ])('asks for publishing: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'package.publish', reason: expect.stringContaining('package.publish, approve') });
  });

  it.each([
    'git subtree split --prefix dist', 'git lfs status', 'git submodule update',
    "git submodule foreach 'git status'", 'git rebase main', "git rebase -x 'git status' main",
    'git bisect start', 'git bisect run git status',
    'docker build .', 'docker buildx build --load .', 'docker build --push=false .',
    'docker build --output type=local,dest=out .', 'docker build -o type=image,push=false .',
    'docker inspect --output type=registry', 'docker build --label type=registry .',
    'python -m twine check dist/*', 'python3 script.py -m twine upload',
    "python3 -c 'print(1)' -m twine upload",
  ])('leaves a harmless command to the mode: %s', (command) => {
    expect(bash(command)).toEqual({ decision: 'none' });
  });

  it.each([
    'git subtree push --force --prefix dist origin main', 'git lfs push --force origin main',
    'git send-pack --force origin main', 'git send-pack origin :old',
    'git push $FLAGS origin main', 'git push ${FORCE:+--force} origin main', 'git push origin "$REFSPEC"',
  ])('keeps the push approval floor: %s', (command) => {
    expect(bash(command, { 'git.push': 'allow' })).toMatchObject({ decision: 'ask', classId: 'git.push' });
  });

  it.each(['git subtree push --prefix dist origin main', 'git lfs push origin main', 'git send-pack origin main'])('permits a configured ordinary push: %s', (command) => {
    expect(bash(command, { 'git.push': 'allow' })).toMatchObject({ decision: 'none', classId: 'git.push' });
  });

  it.each(['curl', 'wget', 'gh api repos/a/b'])('asks for expanded options after %s', (program) => {
    for (const options of ['"${ARGS[@]}"', '"$@"', '"${@}"', '$ARGS', '$CURL_OPTS', '${FLAGS}', '$OPTIONS']) {
      expect(bash(`${program} ${options}`)).toMatchObject({ decision: 'ask', classId: 'shell.opaque', reason: 'Needs approval: command the gate cannot read (shell.opaque, approve)' });
    }
    for (const value of ['$URL', '"$URL"', '"$ARGS"', "'${ARGS[@]}'", "'literal'"]) {
      expect(bash(`${program} ${value}`)).toMatchObject({ decision: 'none', classId: 'read' });
    }
  });

  it.each(['rsync -av dist/ "$TARGET"', 'rsync -av dist/ "${TARGET}"', 'rsync -av dist/ "${HOST}:/var"', 'scp dist/a "$TARGET"'])('asks for a variable transfer target: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'remote.shell', reason: expect.stringContaining('remote.shell, approve') });
  });

  it.each(['rsync -av dist/ local/', 'rsync -av dist/ "./$TARGET"', "rsync -av dist/ '$TARGET'"])('leaves a local transfer to the mode: %s', (command) => {
    expect(bash(command)).toEqual({ decision: 'none' });
  });

  it.each(["git submodule foreach '$COMMAND'", 'git submodule foreach "$COMMAND"', 'git rebase -x "$COMMAND"', 'git bisect run "$COMMAND"'])('asks for an unreadable carried command: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'shell.opaque' });
  });
});

describe('inspector: publishing operations and option values', () => {
  it.each([
  "docker --context production build --push -t acme/app .",
  "docker --context production buildx build --push -t acme/app .",
  "docker --context=production build --push -t acme/app .",
  "docker --context=production buildx build --push -t acme/app .",
  "docker -c production build --push -t acme/app .",
  "docker -c production buildx build --push -t acme/app .",
  "docker --config cfg build --push -t acme/app .",
  "docker --config cfg buildx build --push -t acme/app .",
  "docker --config=cfg build --push -t acme/app .",
  "docker --config=cfg buildx build --push -t acme/app .",
  "docker -H host build --push -t acme/app .",
  "docker -H host buildx build --push -t acme/app .",
  "docker --host=host build --push -t acme/app .",
  "docker --host=host buildx build --push -t acme/app .",
  "docker -l debug build --push -t acme/app .",
  "docker -l debug buildx build --push -t acme/app .",
  "docker --log-level debug build --push -t acme/app .",
  "docker --log-level debug buildx build --push -t acme/app .",
  "docker --tls --tlsverify -D build --push -t acme/app .",
  "docker --tls --tlsverify -D buildx build --push -t acme/app .",
  "docker --tlscacert ca --tlscert cert --tlskey key build --push -t acme/app .",
  "docker --tlscacert ca --tlscert cert --tlskey key buildx build --push -t acme/app .",
  "docker --tlscacert=ca --tlscert=cert --tlskey=key build --push -t acme/app .",
  "docker --tlscacert=ca --tlscert=cert --tlskey=key buildx build --push -t acme/app .",
  "python -mtwine upload dist/*",
  "python -um twine upload dist/*",
  "python -umtwine upload dist/*",
  "python3 -mtwine upload dist/*",
  "python3 -um twine upload dist/*",
  "python3 -umtwine upload dist/*",
  "mvn -B -ntp -DskipTests -Prelease -s settings.xml clean deploy",
  "./gradlew --no-daemon -x test clean build publish",
  "npm --workspace packages/a --access public --tag next publish",
  "pnpm --filter a --filter b --filter c publish",
  "yarn workspaces foreach -A -t --no-private npm publish",
  "pnpm -r exec npm publish",
  "npm run build -- --x && npm publish",
  "npm --unknown publish",
  "npm exec --unknown publish",
  "npm test --unknown publish",
  "docker build --unknown --push .",
  "docker --context x push acme/app",
  "docker build dist --push",
  "docker buildx build dist --push"
])('asks for publishing: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'package.publish', reason: expect.stringContaining('package.publish, approve') });
  });
  it.each([
  "git subtree --prefix dist push origin gh-pages",
  "git subtree --prefix=dist push origin gh-pages",
  "git subtree -P dist push origin gh-pages",
  "git subtree -q -d --prefix dist push origin gh-pages",
  "git subtree --squash --annotate=note --prefix dist push origin gh-pages"
])('asks for a subtree push: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'ask', classId: 'git.push', reason: expect.stringContaining('git.push, approve') });
  });
  it.each([
  "docker --context production build --load -t acme/app .",
  "docker --context production buildx build --load -t acme/app .",
  "docker --context=production build --load -t acme/app .",
  "docker --context=production buildx build --load -t acme/app .",
  "docker -c production build --load -t acme/app .",
  "docker -c production buildx build --load -t acme/app .",
  "docker --config cfg build --load -t acme/app .",
  "docker --config cfg buildx build --load -t acme/app .",
  "docker --config=cfg build --load -t acme/app .",
  "docker --config=cfg buildx build --load -t acme/app .",
  "docker -H host build --load -t acme/app .",
  "docker -H host buildx build --load -t acme/app .",
  "docker --host=host build --load -t acme/app .",
  "docker --host=host buildx build --load -t acme/app .",
  "docker -l debug build --load -t acme/app .",
  "docker -l debug buildx build --load -t acme/app .",
  "docker --log-level debug build --load -t acme/app .",
  "docker --log-level debug buildx build --load -t acme/app .",
  "docker --tls --tlsverify -D build --load -t acme/app .",
  "docker --tls --tlsverify -D buildx build --load -t acme/app .",
  "docker --tlscacert ca --tlscert cert --tlskey key build --load -t acme/app .",
  "docker --tlscacert ca --tlscert cert --tlskey key buildx build --load -t acme/app .",
  "docker --tlscacert=ca --tlscert=cert --tlskey=key build --load -t acme/app .",
  "docker --tlscacert=ca --tlscert=cert --tlskey=key buildx build --load -t acme/app .",
  "docker build --unknown --load .",
  "python -mtwine check dist/*",
  "python -um twine check dist/*",
  "python -umtwine check dist/*",
  "python3 -mtwine check dist/*",
  "python3 -um twine check dist/*",
  "python3 -umtwine check dist/*",
  "npm test -- --runInBand --verbose --no-cache -t publish",
  "docker build --no-cache --pull --progress plain -t push .",
  "docker build --tag push .",
  "docker build --tag=push .",
  "docker build --label --push .",
  "docker --context push images",
  "git subtree --prefix push split",
  "mvn -s deploy clean test",
  "./gradlew -x publish build",
  "npm --tag publish test",
  "pnpm --filter publish test",
  "yarn --cwd publish test",
  "cargo --target publish build",
  "twine --repository upload check dist/*",
  "gem install push",
  "docker image inspect push",
  "npm run publish",
  "npm test foo publish",
  "pnpm run build publish",
  "yarn test foo publish",
  "python3 -mpytest upload",
  "npm run build --tag publish",
  "npm exec echo -- publish",
  "pnpm exec echo -- publish",
  "yarn exec echo -- publish",
  "npm test -- publish",
  "npm run build -- publish",
  "npm exec echo -- publish",
  "pnpm test -- publish",
  "pnpm run build -- publish",
  "pnpm exec echo -- publish",
  "yarn test -- publish",
  "yarn run build -- publish",
  "yarn exec echo -- publish",
  "npm test -t publish",
  "npm test --testNamePattern publish",
  "npm test --grep publish",
  "pnpm test -t publish",
  "pnpm test --testNamePattern publish",
  "pnpm test --grep publish",
  "yarn test -t publish",
  "yarn test --testNamePattern publish",
  "yarn test --grep publish",
  "git subtree --prefix dist split",
  "git subtree --prefix=dist split",
  "git subtree -P dist split",
  "git subtree -q -d --prefix dist split",
  "git subtree --squash --annotate=note --prefix dist split"
])('leaves a harmless operation to the mode: %s', (command) => {
    expect(bash(command)).toMatchObject({ decision: 'none' });
  });
  it('keeps the subtree push floor after options', () => {
    expect(bash('git subtree -q --prefix dist push --force origin main', { 'git.push': 'allow' })).toMatchObject({ decision: 'ask', classId: 'git.push' });
  });
});
