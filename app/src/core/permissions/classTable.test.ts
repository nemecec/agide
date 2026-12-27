import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES, AGENT_START_TOOL_NAMES, CONNECTOR_TOOLS, connectorClassOf, MERGE_TOOL_NAMES, OUTWARD_BUILTIN_TOOLS, OWN_MCP_SERVERS, READ_PREFIXES } from './classTable';
import { ACTION_CLASS_IDS, type ActionClassId, type NetworkCoverage, type OutwardMode } from './types';

const rowOf = (id: ActionClassId) => ACTION_CLASSES.find((row) => row.id === id)!;

/** The table of 0028 section 2 in settings order: mode, what the network limits, hard floor. */
const TABLE: readonly [ActionClassId, OutwardMode, NetworkCoverage, OutwardMode?][] = [
  ['read', 'allow', 'bash-allowlist'],
  ['jira.comment', 'draft', 'not-applicable'],
  ['jira.edit', 'draft', 'not-applicable'],
  ['jira.create', 'draft', 'not-applicable'],
  ['confluence.write', 'draft', 'not-applicable'],
  ['atlassian.write', 'draft', 'not-applicable'],
  ['slack.send', 'draft', 'not-applicable'],
  ['slack.canvas', 'draft', 'not-applicable'],
  ['slack.react', 'notify', 'not-applicable'],
  ['notion.write', 'draft', 'not-applicable'],
  ['notion.delete', 'approve', 'not-applicable'],
  ['claude.write', 'draft', 'not-applicable'],
  ['connector.unknown', 'draft', 'not-applicable'],
  ['github.comment', 'draft', 'bash-allowlist'],
  ['github.create', 'draft', 'bash-allowlist'],
  ['github.approve', 'approve', 'bash-allowlist'],
  ['git.push', 'approve', 'bash-allowlist', 'approve'],
  ['package.publish', 'approve', 'bash-allowlist'],
  ['remote.shell', 'approve', 'bash-allowlist'],
  ['http.write', 'approve', 'bash-allowlist'],
  ['web.fetch', 'approve', 'not-covered'],
  ['shell.opaque', 'approve', 'bash-allowlist', 'approve'],
  ['app.agent_start', 'approve', 'not-applicable'],
  ['assistant.launch', 'approve', 'not-applicable'],
  ['app.merge', 'approve', 'not-applicable', 'approve'],
  ['builtin.outward', 'approve', 'not-covered'],
  ['mcp.other', 'draft', 'not-covered'],
  ['mcp.other.read', 'allow', 'not-covered'],
  ['deploy', 'deny', 'not-applicable'],
];

/** The connector tools each class names, per server. */
const TOOLS: Readonly<Partial<Record<ActionClassId, Readonly<Record<string, string>>>>> = {
  'jira.comment': { Atlassian: 'addCommentToJiraIssue' },
  'jira.edit': { Atlassian: 'editJiraIssue transitionJiraIssue createIssueLink addWorklogToJiraIssue' },
  'jira.create': { Atlassian: 'createJiraIssue' },
  'confluence.write': { Atlassian: 'createConfluencePage updateConfluencePage createConfluenceFooterComment createConfluenceInlineComment' },
  'atlassian.write': { Atlassian: 'createCompassComponent createCompassComponentRelationship createCompassCustomFieldDefinition addTeamworkGraphContext' },
  'slack.send': { Slack: 'slack_send_message slack_schedule_message slack_send_message_draft' },
  'slack.canvas': { Slack: 'slack_create_canvas slack_update_canvas' },
  'slack.react': { Slack: 'slack_add_reaction' },
  'notion.write': {
    Notion:
      'notion-create-pages notion-update-page notion-move-pages notion-duplicate-page notion-create-comment notion-update-comment notion-create-database ' +
      'notion-update-data-source notion-update-view notion-calendar-create-events notion-calendar-update-events notion-calendar-cancel-events ' +
      'notion-send-message-to-session notion-spawn-session notion-stop-session notion-create-folder notion-update-folder notion-create-view ' +
      'notion-create-attachment notion-create-file-upload notion-create-meeting-note notion-link-meeting-note-to-calendar-event ' +
      'notion-create-suggested-edit notion-resolve-suggested-edit notion-set-comment-reaction notion-set-discussion-resolved notion-restore-pages ' +
      'notion-restore-version notion-convert-page-to-skill notion-convert-to-meetings-database notion-upload-skill notion-update-skill-settings ' +
      'notion-update-page-favorites notion-update-sidebar-tabs notion-complete-mcp-setup',
  },
  'notion.delete': { Notion: 'notion-delete-pages notion-delete-databases notion-delete-comment' },
  'claude.write': {
    Claude_Docs: 'create batch update delete',
    Claude_Data: 'certify_query uncertify_query set_certified_query_source share_connector unshare_connector share_live_queries unshare_live_queries',
  },
};
const RULED_CONNECTOR_CLASSES = Object.keys(TOOLS) as ActionClassId[];

describe('action class table', () => {
  it('gives every class its mode, network limit and hard floor, in settings order', () => {
    expect(ACTION_CLASSES.map((row) => [row.id, row.defaultMode, row.network, ...(row.hardFloor === undefined ? [] : [row.hardFloor])]), 'rows').toEqual(TABLE);
    expect([...ACTION_CLASS_IDS].sort(), 'every class id has a row').toEqual(ACTION_CLASSES.map((row) => row.id).sort());
    expect(new Set(ACTION_CLASSES.map((row) => row.title)).size, 'each title is used once').toBe(ACTION_CLASSES.length);
  });

  it('names the tools of each connector class', () => {
    const expected = Object.fromEntries(Object.entries(TOOLS).map(([id, servers]) => [id, Object.entries(servers).map(([server, tools]) => ({ server: `claude_ai_${server}`, tools: tools.split(' ') }))]));
    expect(CONNECTOR_TOOLS, 'connector tools').toEqual(expected);
  });

  it.each(RULED_CONNECTOR_CLASSES)('writes an ask rule for every tool of %s', (id) => {
    const rules = Object.entries(TOOLS[id]!).flatMap(([server, tools]) => tools.split(' ').map((tool) => `mcp__claude_ai_${server}__${tool}`));
    expect(rowOf(id).askRules, `ask rules of ${id}`).toEqual(rules);
  });

  it('writes the ask rules of the shell commands, which hold when the hook fails', () => {
    const withArguments = (commands: string): string[] => commands.split(', ').map((command) => `Bash(${command} *)`);
    const bareToo = (commands: string): string[] => commands.split(', ').flatMap((command) => [`Bash(${command})`, `Bash(${command} *)`]);
    expect(rowOf('git.push').askRules, 'git push').toEqual(bareToo('git push'));
    expect(rowOf('remote.shell').askRules, 'remote shells').toEqual(bareToo('ssh, scp, sftp, rsync, git send-email'));
    expect(rowOf('package.publish').askRules, 'publishers').toEqual(
      bareToo('npm publish, pnpm publish, yarn npm publish, cargo publish, twine upload, uv publish, poetry publish, gem push, docker push, mvn deploy, gradle publish'),
    );
    expect(rowOf('github.comment').askRules, 'GitHub comments').toEqual(withArguments('gh pr comment, gh issue comment, gh pr review'));
    expect(rowOf('github.create').askRules, 'GitHub creations').toEqual(withArguments('gh pr create, gh issue create, gh pr edit, gh issue edit, gh gist, gh label'));
    expect(rowOf('github.approve').askRules, 'GitHub approvals').toEqual(
      [...withArguments(
        'gh pr merge, gh pr ready, gh pr reopen, gh issue close, gh issue reopen, gh issue delete, gh issue transfer, gh issue lock, gh release, ' +
          'gh workflow run, gh run rerun, gh run cancel, gh secret, gh variable, gh repo, gh pr close',
      ), 'Bash(gh pr review --approve*)', 'Bash(gh pr review * --approve*)', 'Bash(gh pr review --request-changes*)', 'Bash(gh pr review * --request-changes*)', 'Bash(gh pr review -a*)', 'Bash(gh pr review * -a*)', 'Bash(gh pr review -r*)', 'Bash(gh pr review * -r*)'],
    );
  });

  it('writes the ask rules of the tools that start agents, merge their work or reach outside the machine', () => {
    expect(rowOf('app.agent_start').askRules, 'agent starts').toEqual(['mcp__app__task_start', 'mcp__app__swarm_start']);
    expect(AGENT_START_TOOL_NAMES, 'names the inspector uses for agent starts').toEqual(rowOf('app.agent_start').askRules);
    expect(rowOf('app.merge').askRules, 'merges').toEqual(['mcp__app__swarm_merge']);
    expect(MERGE_TOOL_NAMES, 'names the inspector uses for merges').toEqual(rowOf('app.merge').askRules);
    expect(rowOf('builtin.outward').askRules, 'outward built-in tools').toEqual(['RemoteTrigger', 'PublishPlugin', 'ShareOnboardingGuide', 'Artifact']);
    expect(OUTWARD_BUILTIN_TOOLS, 'names the inspector uses for built-in tools').toEqual(rowOf('builtin.outward').askRules);
  });

  it('leaves the classes only the inspector finds without a rule', () => {
    const unruled = ACTION_CLASSES.filter((row) => row.askRules.length === 0).map((row) => row.id);
    expect(unruled, 'classes without ask rules').toEqual(['read', 'connector.unknown', 'http.write', 'web.fetch', 'shell.opaque', 'mcp.other', 'mcp.other.read', 'deploy']);
  });

  it('keeps the lists that let a call through short', () => {
    expect(OWN_MCP_SERVERS, 'servers of the app').toEqual(['app', 'agide-browser']);
    expect(READ_PREFIXES, 'prefixes of a read').toEqual(['get', 'search', 'list', 'read', 'fetch', 'query', 'lookup', 'view']);
  });
});

describe('class of a connector tool', () => {
  it('finds each tool on its own server', () => {
    for (const [id, servers] of Object.entries(TOOLS)) {
      for (const [server, tools] of Object.entries(servers)) for (const tool of tools.split(' ')) expect(connectorClassOf(`claude_ai_${server}`, tool), `${server} ${tool}`).toBe(id);
    }
  });

  it('finds a tool of a renamed or second connector by its name', () => {
    expect(connectorClassOf('claude_ai_Atlassian_v2', 'transitionJiraIssue'), 'second Atlassian server').toBe('jira.edit');
    expect(connectorClassOf('claude_ai_Other', 'notion-delete-pages'), 'Notion deletion elsewhere').toBe('notion.delete');
    expect(connectorClassOf('claude_ai_Other', 'share_connector'), 'Claude Data write elsewhere').toBe('claude.write');
  });

  it('matches the short generic names only on the Claude Docs server', () => {
    for (const tool of ['create', 'batch', 'update', 'delete']) {
      expect(connectorClassOf('claude_ai_Claude_Docs', tool), `${tool} on Claude Docs`).toBe('claude.write');
      expect(connectorClassOf('claude_ai_Other', tool), `${tool} elsewhere`).toBeUndefined();
      expect(connectorClassOf('claude_ai_Claude_Data', tool), `${tool} on Claude Data`).toBeUndefined();
    }
  });

  it('gives a tool outside the table no class', () => {
    expect(connectorClassOf('claude_ai_Slack', 'slack_read_thread'), 'read tool').toBeUndefined();
    expect(connectorClassOf('claude_ai_Slack', 'slack_delete_message'), 'unlisted write').toBeUndefined();
    expect(connectorClassOf('claude_ai_Slack', 'toString'), 'name of an inherited member').toBeUndefined();
  });
});

it('documents the publishing static rules and inspector forms', () => {
  const record = readFileSync(new URL('../../../../docs/decisions/0028-permission-model-and-task-start-design.md', import.meta.url), 'utf8');
  const row = record.split('\n').find((line) => line.startsWith('| `package.publish` |'))!.split('|');
  const forms = [...row[4]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]).filter((text) => text !== ' *');
  expect(forms.flatMap((form) => [`Bash(${form})`, `Bash(${form} *)`]), 'documented publishing ask rules').toEqual(rowOf('package.publish').askRules);
  expect(row[5], 'inspector publishing forms').toContain('Python module forms, Docker build uploads, options before operations, Maven plugin goals and Gradle project tasks rely on the inspector');
  for (const runner of ['npm exec', 'npx', 'pnpm exec', 'pnpm dlx', 'yarn exec', 'yarn dlx', 'yarn workspace <name>']) expect(row[5], `carried commands of ${runner}`).toContain(`\`${runner}\``);
  expect(row[5], 'the answer for an unknown option or word').toContain('An option or a word the inspector does not know asks when a publishing word follows it before `--`');
});

it('documents the unknown test option exception for publishing arguments', () => {
  const record = readFileSync(new URL('../../../../docs/decisions/0028-permission-model-and-task-start-design.md', import.meta.url), 'utf8');
  expect(record).toContain('do not name publishing operations unless an unknown option precedes them');
  expect(record).toContain('`npm test --watchAll=false publish` asks as `package.publish`');
});

it('documents condition handling and the publishing and push exceptions in their rows', () => {
  const record = readFileSync(new URL('../../../../docs/decisions/0028-permission-model-and-task-start-design.md', import.meta.url), 'utf8');
  const push = record.split('\n').find((line) => line.startsWith('| `git.push` |'))!;
  const publish = record.split('\n').find((line) => line.startsWith('| `package.publish` |'))!;
  for (const goal of ['release:prepare', 'release:prepare-with-pom', 'release:branch', 'release:rollback']) expect(push).toContain(goal);
  for (const form of ['--mirror', '--prune', '-uf', '-qd', '"+main"']) expect(push).toContain(form);
  for (const form of ['publishToMavenLocal', 'publish…PublicationToMavenLocal', 'unless an unknown option precedes them', 'release:stage']) expect(publish).toContain(form);
  expect(record).toContain('Double bracket conditions: `[[ … ]]`');
  expect(record).toContain('A condition whose boundaries or expansions cannot be read is `shell.opaque`');
});
