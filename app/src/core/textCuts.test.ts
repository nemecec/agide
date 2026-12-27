import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { accessDiffPreview } from './access/accessCard';
import { entriesOfLine } from './agents/transcriptFiles';
import { formatAxLine } from './browser/axTree';
import { sanitizeTitle } from './browser/redaction';
import { truncateAtLine } from './browser/results';
import { quotedValue } from './coord/untrusted';
import type { InboxService } from './inbox/index';
import { detailsFrom, messageFrom } from './inbox/itemText';
import { describeDiff } from './layout/diff';
import { suggestedFileName } from './notes/createNoteHandlers';
import { titleFromFacts } from './notes/markdown';
import { newNoteTitle } from './notes/noteTitle';
import { baseFixDraft } from './review/base/baseDraft';
import { SwarmReviewFacts } from './review/manager/SwarmReviewFacts';
import { untrusted } from './review/rules/reasons';
import { sectionHit } from './review/threads/context';
import { chooseEntries } from './summary/transcriptInput';
import { ApprovalItems, type OpenedApproval } from './swarm/manager/ApprovalItems';
import { statusForCaller, swarmTitle } from './swarm/manager/callerView';
import type { AgentEntry, SwarmEntry } from './swarm/manager/entries';
import { renderInputs } from './swarm/manager/inputs';
import { agentRow } from './swarm/manager/rows';
import type { SwarmStatus } from './swarm/types';
import { SwarmWorkspaces } from './swarm/workspace/SwarmWorkspaces';
import { composePrompt, composeTaskSourceFile } from './tasks/promptComposer';
import { sourceTitle } from './tasks/parseSource';
import type { PullRequestInfo } from './tasks/types';
import { copyrightLine } from './theme/vscode/license';

const ROCKET = '🚀';
const rockets = (text: string): number => text.split(ROCKET).length - 1;

/** Half a character in the text itself, or as the escape that `JSON.stringify` writes for it. */
const HALF = /\p{Cs}|\\ud[89a-f]/iu;

const pr: PullRequestInfo = { number: 1, title: 'Fix', url: 'https://github.com/acme/app/pull/1', state: 'OPEN', author: 'octocat', headRefName: 'fix', baseRefName: 'main', isCrossRepository: false, body: '', files: [] };
const source = { kind: 'pull-request', host: 'github.com', owner: 'acme', repo: 'app', number: 1 } as const;
const draft = { repositoryPath: '/work', commitId: 'a'.repeat(40), policyHash: 'b'.repeat(64), command: 'pnpm test', permissionMode: 'auto', failures: [], outputTail: '' } as const;
const dependency = { name: 'worker', outcome: 'done', files: [] };
const entry = { spec: { name: 'worker', workspace: 'scratch' }, tier: {}, meta: {}, started: true, state: 'done' } as unknown as AgentEntry;
const swarm = { id: 'swarm', ledger: { spendOf: () => ({}) } } as unknown as SwarmEntry;

function approvalMessage(command: string): string {
  const posted: Parameters<InboxService['post']>[0][] = [];
  const items = new ApprovalItems({ post: (item: Parameters<InboxService['post']>[0]) => posted.push(item) } as unknown as InboxService, { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined }, () => new Date(0), () => 1, () => undefined);
  items.open({ swarmId: 'swarm', agent: 'worker', sessionId: 's', folderId: 'f', requestId: 'r', request: { tool_name: 'Bash', input: { command } }, mode: 'default' } as unknown as OpenedApproval);
  return posted[0]!.message;
}

function resultForReview(resultText: string): string {
  const manager = { status: () => ({ agents: [{ name: 'worker', sessionId: 's', workspace: 'scratch', state: 'done', spend: {} }] }), reviewInputs: () => ({ agents: new Map([['worker', { resultText, deniedTools: [] }]]) }) };
  return new SwarmReviewFacts(manager as never, {} as never).captureFacts('swarm', 'worker')!.resultText!;
}

const CUTS: readonly (readonly [string, (text: string) => string])[] = [
  ['the description of a pull request', (text) => composeTaskSourceFile(source, { ...pr, body: text }, 'n')],
  ['the instruction of a task', (text) => composePrompt({ source: { kind: 'prompt', text }, author: { kind: 'user' }, workdir: {} })],
  ['the repository guidance of a task', (text) => composePrompt({ source: { kind: 'prompt', text: 'go' }, author: { kind: 'user' }, workdir: { repository: 'acme/app' }, claudeMd: text })],
  ['the title of a task', (text) => sourceTitle({ kind: 'prompt', text })],
  ['the message of an inbox item', messageFrom],
  ['the details of an inbox item', detailsFrom],
  ['the title that a note is given', (text) => newNoteTitle({ title: text }, undefined, { kind: 'user' }).title],
  ['the title that a note takes from its heading', (text) => newNoteTitle({}, text, { kind: 'user' }).title],
  ['the title that a note takes from a changed heading', (text) => titleFromFacts({ headings: [{ text }] } as unknown as Parameters<typeof titleFromFacts>[0])!],
  ['the file name of a note', (text) => suggestedFileName({ title: text, format: 'text' })],
  ['a quoted value for an agent', (text) => quotedValue(text)],
  ['a raw transcript line', (text) => entriesOfLine(text)[0]!.text],
  ['a transcript entry for the summary', (text) => chooseEntries(undefined, [{ role: 'user', text }])[0]!.text],
  ['a changed value of a layout', (text) => describeDiff({ added: [], removed: [], moved: [], changed: [], arrangementChanged: false, activeTabsChanged: false, titleChanged: { from: text, to: '' } })[0]!],
  ['agent text in the evidence of a review', (text) => untrusted(text).text],
  ['the section name of a hunk', (text) => sectionHit({ section: text, newStart: 1 } as unknown as Parameters<typeof sectionHit>[0], 'new')!.name],
  ['the name of a failing test in a base fix', (text) => baseFixDraft({ ...draft, failures: [{ suite: 's', name: text }] }).definition.agents[0]!.prompt],
  ['the output of the check in a base fix', (text) => baseFixDraft({ ...draft, outputTail: text }).definition.agents[0]!.prompt],
  ['the command in the goal of a base fix', (text) => baseFixDraft({ ...draft, command: text }).definition.goal],
  ['the result of an agent for its review', resultForReview],
  ['the name of a page element', (text) => formatAxLine({ depth: 0, role: 'button', name: text, value: '', backendNodeId: 1, protected: false, disabled: false, checked: undefined }, undefined, '')],
  ['the title of a page', sanitizeTitle],
  ['a changed line of an access card', (text) => accessDiffPreview('', `${text}\n${text}`).lines[0]!.text],
  ['page content without a line break', (text) => truncateAtLine(text, 101).text],
  ['the copyright line of a theme', (text) => copyrightLine(`Copyright ${text}`)],
  ['the title of the folder of a swarm', (goal) => swarmTitle({ goal })],
  ['the error in the inputs of an agent', (text) => renderInputs([{ ...dependency, error: text }])],
  ['the result in the inputs of an agent', (text) => renderInputs([{ ...dependency, text }])],
  ['the stored result of an agent', (text) => agentRow(swarm, { ...entry, text }).result_text!],
  ['the approval message of an agent', approvalMessage],
  ['the input of an open approval for a session', (text) => {
    const status = { warnings: [], agents: [{ name: 'worker', openApprovals: [{ request: { input: { command: text } } }] }] } as unknown as SwarmStatus;
    return JSON.stringify(statusForCaller(status, { kind: 'mcp', sessionId: 's', folderId: 'f' }));
  }],
];

describe('text that is cut at a limit', () => {
  // The characters have two units. The letter in front moves them against a cut that keeps the start of the text, the letter behind against one that keeps the end.
  it.each(CUTS)('ends on a whole character: %s', (_name, cut) => {
    for (const text of [ROCKET.repeat(6_000), `a${ROCKET.repeat(6_000)}`, `${ROCKET.repeat(6_000)}b`]) {
      const shown = cut(text);
      expect(rockets(shown), 'the start or the end of the text is kept').toBeGreaterThan(10);
      expect(rockets(shown), 'the text is cut').toBeLessThan(6_000);
      expect(shown, 'no half character').not.toMatch(HALF);
    }
  });

  it('ends on a whole character: the preview of a patch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agide-text-cuts-'));
    try {
      const file = join(dir, 'worker.patch');
      writeFileSync(file, `a${ROCKET.repeat(60_000)}`);
      const preview = await new SwarmWorkspaces({} as never).readPatch(file);
      expect(preview.truncated, 'the patch is over the limit').toBe(true);
      expect(preview.text, 'no half character').not.toMatch(HALF);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
