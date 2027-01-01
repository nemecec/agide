// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMonacoRig, type FakeMonacoRig } from '../../editor/fakeMonaco.setup';
import type { EditorHostState } from '../../editor/editorHost';
import { chooseOption, click, openMenu as openMenuOf, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { baseEntry, CHANGESET, changesetRecord, checkRecord, detailFixture, failureSets, fileRecord, hex, hunkRecord, reasonRecord, reportRecord, runRecord, summaryRecord, testRef, testSummary, threadRecord, userMessage } from './reviewFixtures';
import { installReviewApi, type ReviewServer } from './reviewTestApi.setup';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('../../editor/editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { ChangesetView } = await import('./ChangesetView');

let rig: FakeMonacoRig;

let rendered: Rendered | undefined;
let server: ReviewServer;
const onOpenChangeset = vi.fn();
const onBack = vi.fn();

afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  onOpenChangeset.mockClear();
  onBack.mockClear();
});
beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  rig = fakeMonacoRig();
  hostState.current = { host: rig.host, error: undefined };
});

const waitForPreview = async (): Promise<void> => {
  for (let attempt = 0; attempt < 20 && (document.querySelector('[data-testid="review-send-back-text-toggle"]') === null && document.querySelector('[data-testid="review-send-back-preview-error"]') === null); attempt += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  }
};

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = (id: string) => byId(id)?.textContent ?? '';

async function mount(detail: Parameters<typeof detailFixture>[0] = {}, responders: Record<string, unknown> = {}, hunks = [hunkRecord(0, 0, ' keep\n-old\n+new')]): Promise<void> {
  server = installReviewApi({ detail: detailFixture(detail), hunks, list: [] }, responders);
  rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
  await flush();
}

describe('ChangesetView content', () => {
  it('shows the state, the rung with its meaning and the counts', async () => {
    await mount();
    expect(text('review-state'), 'state word').toBe('Needs you');
    expect(text('review-rung'), 'rung and its meaning').toBe('Rung C: Your decision');
    expect(text('review-title'), 'agent and sequence').toContain('worker');
  });

  it('lists every reason with its source, its evidence and its rung, and says which ones are hard', async () => {
    await mount({
      reasons: [
        reasonRecord('size.large', { source: 'rule', evidence: { added: 410 }, minRung: 'C' }),
        reasonRecord('path.protected', { source: 'rule', subject: '.github/workflows/ci.yml', evidence: { glob: { untrusted: true, text: '.github/**' } }, minRung: 'E', hard: true }),
        reasonRecord('claim.low_confidence', { source: 'claim', minRung: 'B' }),
      ],
    });
    const rows = all('review-reason');
    expect(rows.map((row) => row.getAttribute('data-reason')), 'highest rung first').toEqual(['path.protected', 'size.large', 'claim.low_confidence']);
    expect(rows[0]!.textContent, 'source in words, subject and rung').toContain('Rule');
    expect(rows[0]!.textContent, 'the subject path shows').toContain('.github/workflows/ci.yml');
    expect(rows[0]!.textContent, 'hard reasons say so').toContain('Hard: a policy cannot lower it');
    expect(rows[0]!.textContent, 'agent text inside evidence is labelled').toContain('(text from the agent)');
    expect(rows[1]!.textContent, 'evidence key and value').toContain('added410');
    expect(rows[2]!.textContent, 'the claim source').toContain('Agent claim');
  });

  it('says when no reason raised the rung', async () => {
    await mount({ reasons: [], changeset: changesetRecord({ rung: 'A', state: 'accepted' }) });
    expect(text('review-no-reasons'), 'empty reasons').toContain('so it is A');
  });

  it('shows the check result with its output tail as text and the base comparison', async () => {
    await mount({ checks: [checkRecord({ outcome: 'failed', exitCode: 1, outputTail: '<script>1</script>\nFAIL one' }), checkRecord({ id: 'b', target: 'base', changesetId: null, outcome: 'failed' })] });
    expect(text('review-check-chip'), 'check outcome').toBe('Check failed');
    expect(text('review-check'), 'command and exit code').toContain('pnpm test');
    expect(text('review-check-output'), 'output as characters').toContain('<script>1</script>');
    expect(document.querySelector('script'), 'no element came from the output').toBeNull();
    expect(text('review-check'), 'untrusted note').toContain('untrusted');
    expect(text('review-check-base'), 'a failing check on a red base cannot tell good changes from bad, and the user decides').toBe('The same check fails on the base commit as well, so it cannot tell good changes from bad. You decide.');
  });

  it('says that a change made a red base green, and what a green base showed', async () => {
    await mount({ checks: [checkRecord({ outcome: 'passed' }), checkRecord({ id: 'b', target: 'base', changesetId: null, outcome: 'failed' })] });
    expect(text('review-check-base'), 'the change made the base pass').toBe('The same check fails on the base commit, and this change made it pass.');
    await rendered?.unmount();
    await mount({ checks: [checkRecord({ outcome: 'failed', exitCode: 1 }), checkRecord({ id: 'b', target: 'base', changesetId: null, outcome: 'passed' })] });
    expect(text('review-check-base'), 'the base passed, so the failure is the change').toBe('On the base commit the same check passed.');
  });

  it('shows the failing sets of the checkpoint run and the base line of the changeset next to the check', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await mount({
      checks: [checkRecord({ outcome: 'failed', exitCode: 1, tests: testSummary() })],
      failures: failureSets({ new: [testRef('rejects an empty name')], known: [testRef('keeps the cursor')] }),
    });
    server.baseStatus = [baseEntry({ state: 'red' })];
    server.fake.emit({ type: 'review.base_changed', swarmId: 'sw1', commitId: hex(1, 40), policyHash: hex(6), jobId: 'bjob_0000000000000001', state: 'red' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60)));
    expect(all('review-test-list-heading').map((heading) => heading.textContent), 'the sets of the detail').toEqual(['New failures (1)', 'Known on the base (1)']);
    expect(text('review-base-line'), 'the base line of the changeset base commit and policy, after a base job changed').toContain('Base check: red, confirmed by a second run.');
    expect(server.calls('review_base_status'), 'the swarm of the changeset is asked').toContainEqual({ swarmId: 'sw1' });
    expect(server.calls('review_base_verdict'), 'the base commit of the changeset is asked').toContainEqual({ repository: 'repo', base: hex(1, 40) });
  });

  it('says that no check ran when there is none', async () => {
    await mount({ checks: [] });
    expect(text('review-no-check'), 'no check').toContain('No project check ran');
  });

  it('shows the reviewer report with the author line, the model, the claim check and the findings', async () => {
    await mount({ report: reportRecord({ summary: 'Looks <i>mostly</i> fine' }), runs: [runRecord({ model: 'sonnet', promptVersion: 'v7' })] });
    expect(text('review-verdict'), 'verdict').toBe('Reviewer: revise');
    expect(text('review-report'), 'author line names the reviewer, model and prompt').toContain('Summary written by the reviewer agent (sonnet, prompt v7)');
    expect(text('review-report-summary'), 'summary as text').toBe('Looks <i>mostly</i> fine');
    expect(document.querySelector('i'), 'no element came from the summary').toBeNull();
    expect(text('review-report'), 'claim check in words').toContain('confirmed the claim in part');
    expect(all('review-finding'), 'the finding').toHaveLength(1);
  });

  it('says what happened when the reviewer did not report', async () => {
    await mount({ runs: [runRecord({ state: 'failed', failure: 'timeout' })] });
    expect(text('review-no-report'), 'failed run').toContain('failed (timeout)');
    await rendered!.unmount();
    await mount({ runs: [] });
    expect(text('review-no-report'), 'no run').toContain('No reviewer ran');
  });

  it('marks the claim as not verified and shows who wrote it, with its tests and what it could not verify', async () => {
    await mount();
    const claim = text('review-claim');
    expect(claim, 'not verified by Agide').toContain('Claim, not verified by Agide');
    expect(claim, 'author').toContain('written by the working agent');
    expect(claim, 'summary').toContain('Validated the signup form.');
    expect(claim, 'tests it says it ran').toContain('pnpm test');
    expect(claim, 'what it could not verify').toContain('browser behaviour');
    await rendered!.unmount();
    await mount({ changeset: changesetRecord({ claim: { source: 'result', text: 'all done' } }) });
    expect(text('review-claim'), 'a result text claim says it is not a report').toContain('did not call report_outcome');
    await rendered!.unmount();
    await mount({ changeset: changesetRecord({ claim: null }) });
    expect(text('review-no-claim'), 'no claim').toContain('no account');
  });

  it('lists the files with their reasons, findings and seen state', async () => {
    await mount({
      reasons: [reasonRecord('config.ci', { subject: 'src/rules.ts' })],
      report: reportRecord(),
      seenHunks: [],
    });
    const rows = all('review-file-row');
    expect(rows.map((row) => row.getAttribute('data-file')), 'both files').toEqual(['0', '1']);
    expect(rows[0]!.textContent, 'the finding flags the first file').toContain('Flagged');
    expect(rows[1]!.textContent, 'the reason gives the second file its rung and flag').toContain('Rung C');
    expect(text('review-unseen-total'), 'the total of unseen hunks').toBe('2 hunks not seen');
  });
});

describe('ChangesetView decisions', () => {
  it('accepts with the content hash and rung it shows, then reloads', async () => {
    await mount({ report: reportRecord({ verdict: 'accept', findings: [] }) });
    await click(byId('review-accept')!);
    expect(server.calls('review_accept'), 'the expected hash and rung of the loaded changeset').toEqual([{ changesetId: CHANGESET, expectedHash: hex(5), expectedRung: 'C', withoutReviewer: false }]);
  });

  it('shows the refusal of a stale accept and keeps the view', async () => {
    await mount({ report: reportRecord({ verdict: 'accept', findings: [] }) }, { review_accept: { ok: false, error: { code: 'refused', message: 'the changeset changed since you looked' } } });
    await click(byId('review-accept')!);
    expect(text('review-action-error'), 'the manager message shows').toContain('the changeset changed since you looked');
    expect(byId('review-accept'), 'the button stays').not.toBeNull();
  });

  it('asks for the without-the-reviewer tick at rung B without a report and records it in the call', async () => {
    await mount({ changeset: changesetRecord({ rung: 'B', state: 'queued_for_budget' }), runs: [] });
    const accept = byId('review-accept') as HTMLButtonElement;
    expect(accept.disabled, 'accept waits for the tick').toBe(true);
    await click(byId('review-without-reviewer')!);
    expect(accept.disabled, 'the tick enables it').toBe(false);
    await click(accept);
    expect(server.calls('review_accept'), 'the call carries the tick').toEqual([{ changesetId: CHANGESET, expectedHash: hex(5), expectedRung: 'B', withoutReviewer: true }]);
  });

  it('disables every decision of a superseded changeset, says why and opens the newest one', async () => {
    server = installReviewApi({
      detail: detailFixture({ changeset: changesetRecord({ state: 'superseded' }) }),
      list: [summaryRecord({ id: 'cs_0000000000000001', seq: 1, state: 'superseded' }), summaryRecord({ id: 'cs_0000000000000002', seq: 2 })],
    });
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(text('review-superseded'), 'the banner explains').toContain('newer changeset replaced this one');
    for (const id of ['review-accept', 'review-send-back', 'review-reject', 'review-escalate']) expect((byId(id) as HTMLButtonElement).disabled, `${id} is disabled`).toBe(true);
    expect(byId('review-mark-summary'), 'no marking on a closed changeset').toBeNull();
    await click(byId('review-open-newest')!);
    expect(onOpenChangeset, 'the newest changeset of the same agent').toHaveBeenCalledWith('cs_0000000000000002');
  });

  it('leaves navigation alone when the newest-changeset lookup finishes after the view closes', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    await mount({ changeset: changesetRecord({ state: 'superseded' }) }, { review_list: () => pending });
    await click(byId('review-open-newest')!);
    await rendered!.unmount();
    rendered = undefined;
    await act(async () => release({ changesets: [summaryRecord({ id: 'cs_0000000000000002', seq: 2 })] }));
    expect(onOpenChangeset, 'a late lookup cannot reopen a view the user leaves').not.toHaveBeenCalled();
  });

  it('keeps a later dialog and its text when a cancelled dialog finishes submitting', async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    await mount({}, { review_reject: () => pending });
    await click(byId('review-reject')!);
    await setValue(byId('review-reject-reason') as HTMLTextAreaElement, 'A reason');
    await click(byId('review-reject-dialog-confirm')!);
    await click(document.querySelector('[data-dialog-cancel]')!);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await click(byId('review-send-back')!);
    await setValue(byId('review-send-back-message') as HTMLTextAreaElement, 'Keep this later message');
    await act(async () => release({ changeset: server.detail.changeset }));
    expect((byId('review-send-back-message') as HTMLTextAreaElement | null)?.value).toBe('Keep this later message');
  });

  it('reloads the view when a rejection goes through after its dialog was cancelled', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    await mount({}, { review_reject: () => pending });
    await click(byId('review-reject')!);
    await setValue(byId('review-reject-reason') as HTMLTextAreaElement, 'A reason');
    await click(byId('review-reject-dialog-confirm')!);
    await click(document.querySelector('[data-dialog-cancel]')!);
    server.detail = { ...server.detail, changeset: changesetRecord({ state: 'rejected' }) };
    await act(async () => release({ changeset: server.detail.changeset }));
    expect(byId('review-rejected'), 'the decision shows').not.toBeNull();
  });

  it('prepares the send-back again when a draft comment is stored while the dialog is open', async () => {
    vi.useFakeTimers();
    await mount();
    await click(byId('review-send-back')!);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(text('review-send-back-text'), 'the message without the comment').toContain('Agide review of your work');
    server.detail = { ...server.detail, threads: [threadRecord({ messages: [userMessage({ body: 'Typed just before' })] })] };
    server.fake.emit({ type: 'review.thread', changesetId: CHANGESET } as never);
    await act(async () => vi.advanceTimersByTimeAsync(100));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(text('review-send-back-text'), 'the message holds the comment that goes with it').toContain('Typed just before');
  });

  it('rejects only with a reason and sends the hash it shows', async () => {
    await mount();
    await click(byId('review-reject')!);
    const confirm = byId('review-reject-dialog-confirm') as HTMLButtonElement;
    expect(confirm.disabled, 'no reason, no reject').toBe(true);
    await setValue(byId('review-reject-reason') as HTMLTextAreaElement, 'Out of scope');
    await click(confirm);
    expect(server.calls('review_reject'), 'hash and reason').toEqual([{ changesetId: CHANGESET, expectedHash: hex(5), reason: 'Out of scope' }]);
  });

  it('sends back with the message, shows the threads that go with it, the findings to include and the message that is sent', async () => {
    await mount({ threads: [threadRecord()], report: reportRecord() });
    await click(byId('review-send-back')!);
    expect(text('review-send-back-drafts'), 'threads listed with path and line').toContain('src/form.ts:11');
    await waitForPreview();
    expect(server.calls('review_send_back')[0], 'the first call asks for the preview and sends nothing').toEqual({ changesetId: CHANGESET, expectedHash: hex(5), preview: true });
    expect(text('review-send-back-text'), 'the message the agent receives shows as text').toContain('Why not trim first?');
    await setValue(byId('review-send-back-message') as HTMLTextAreaElement, 'Please fix');
    expect((byId('review-send-back-dialog-confirm') as HTMLButtonElement).disabled, 'confirm waits until the preview of the new input is there').toBe(true);
    await click(byId('review-send-back-finding')!);
    await waitForPreview();
    await click(byId('review-send-back-dialog-confirm')!);
    expect(server.calls('review_send_back').at(-1), 'message and the chosen finding id').toEqual({ changesetId: CHANGESET, expectedHash: hex(5), message: 'Please fix', findingIds: ['rep1:0'] });
  });

  it('stores the comments that are typed and not stored before it opens the send-back, which lists and sends them', async () => {
    await mount({ threads: [threadRecord()] }, {}, FILE_ZERO);
    const zones = [...diff().modified.zones.values()] as { domNode: HTMLElement }[];
    const draft = zones.map((zone) => zone.domNode.querySelector<HTMLTextAreaElement>('[data-testid="review-thread-text"]')).find((box) => box !== null);
    await setValue(draft!, 'Typed in the draft');
    await click(byId('review-comment-changeset')!);
    await setValue(byId('review-changeset-threads')!.querySelector('textarea')!, 'Typed in a new comment');
    await click(byId('review-send-back')!);
    await waitForPreview();
    const called = server.fake.invoke.mock.calls.map(([id, input]) => (id === 'review_thread' ? (input as { action: string }).action : id)).filter((id) => ['edit', 'create', 'review_send_back'].includes(id));
    expect(called, 'both stores come before the preview').toEqual(['edit', 'create', 'review_send_back']);
    for (const body of ['Typed in the draft', 'Typed in a new comment']) {
      expect(text('review-send-back-drafts'), `the dialog lists "${body}"`).toContain(body);
      expect(text('review-send-back-text'), `the message holds "${body}"`).toContain(body);
    }
  });

  it('opens no send-back while a typed comment is refused, says why and keeps the text', async () => {
    await mount({ threads: [threadRecord({ level: 'changeset' })] }, { review_thread: { ok: false, error: { code: 'failed', message: 'the database is busy' } } }, []);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'Keep this comment');
    await click(byId('review-send-back')!);
    await flush();
    expect(byId('review-send-back-dialog'), 'no dialog').toBeNull();
    expect(text('review-action-error'), 'the reason').toContain('the database is busy');
    expect((byId('review-thread-text') as HTMLTextAreaElement | null)?.value, 'the text stays').toBe('Keep this comment');
    server.fake.respond('review_thread', server.detail.threads[0]);
    await click(byId('review-send-back')!);
    await flush();
    expect([byId('review-send-back-dialog') !== null, byId('review-action-error')], 'the dialog opens once the comment is stored, and the reason is gone').toEqual([true, null]);
  });

  it('leaves a dialog open that the user opened while the comments are stored', async () => {
    let release!: (value: unknown) => void;
    await mount({ report: reportRecord({ verdict: 'accept', findings: [] }), threads: [threadRecord({ level: 'changeset' })] }, { review_thread: () => new Promise((resolve) => { release = resolve; }) }, []);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'Slow to store');
    await click(byId('review-send-back')!);
    expect([byId('review-send-back')!.hasAttribute('data-loading'), (byId('review-accept') as HTMLButtonElement).disabled], 'the send-back waits, and nothing is accepted meanwhile').toEqual([true, true]);
    await click(byId('review-reject')!);
    await setValue(byId('review-reject-reason') as HTMLTextAreaElement, 'A reason');
    await act(async () => release(server.detail.threads[0]));
    await flush();
    expect((byId('review-reject-reason') as HTMLTextAreaElement | null)?.value, 'the reason stays').toBe('A reason');
  });

  it('keeps an accept that is running busy while the send-back opens', async () => {
    await mount({ report: reportRecord({ verdict: 'accept', findings: [] }) }, { review_accept: () => new Promise(() => undefined) });
    await click(byId('review-accept')!);
    await flush();
    await click(byId('review-send-back')!);
    await flush();
    expect(byId('review-accept')!.hasAttribute('data-loading'), 'the accept has no answer yet').toBe(true);
    await click(byId('review-accept')!);
    await flush();
    expect(server.calls('review_accept'), 'one accept is sent').toHaveLength(1);
  });

  it('shows the message of the send-back as text with the hidden characters escaped', async () => {
    await mount({ threads: [threadRecord({ body: 'before\u202Eafter' })] });
    await click(byId('review-send-back')!);
    await waitForPreview();
    expect(text('review-send-back-text'), 'the preview shows the override character as an escape').toContain('before\\u{202E}after');
    expect(text('review-send-back-text'), 'and not as the character').not.toContain('\u202E');
  });

  it('names the threads whose context the send-back cut by their place, never by their id', async () => {
    const entry = threadRecord({ id: 'th_00000000000c', startLine: 20, endLine: 24 });
    await mount({ threads: [entry, threadRecord({ id: 'th_00000000000d', level: 'file' })] });
    server.trimmed = ['th_00000000000c: context lines cut', 'th_00000000000d: selected lines cut', 'th_0000000000ff: selected lines cut', 'an entry without an id'];
    await click(byId('review-send-back')!);
    await waitForPreview();
    const notice = text('review-send-back-trimmed');
    expect(notice, 'a line thread by path and lines').toContain('src/form.ts:20-24: context lines cut');
    expect(notice, 'a file thread by path').toContain('src/form.ts: selected lines cut');
    expect(notice, 'the id of a listed thread is not shown').not.toContain('th_00000000000c');
    expect(notice, 'an id that matches no listed thread stays as it came').toContain('th_0000000000ff: selected lines cut');
    expect(notice, 'an entry without an id stays as it came').toContain('an entry without an id');
  });

  it('shows what the send-back cut before the user confirms, and refuses to confirm a message that cannot be built', async () => {
    await mount({ threads: [threadRecord()] });
    server.trimmed = ['the context lines of two threads'];
    await click(byId('review-send-back')!);
    await waitForPreview();
    expect(text('review-send-back-trimmed'), 'the cut is named').toContain('the context lines of two threads');
    await rendered!.unmount();
    await mount({ threads: [threadRecord()] }, { review_send_back: { ok: false, error: { code: 'invalid_input', message: 'Too much text for one send-back' } } });
    await click(byId('review-send-back')!);
    await waitForPreview();
    expect(text('review-send-back-preview-error'), 'the refusal shows in the preview').toContain('Too much text for one send-back');
    expect((byId('review-send-back-dialog-confirm') as HTMLButtonElement).disabled, 'no confirm for a message that cannot be built').toBe(true);
  });

  it('says how many comments the send-back leaves out because their code changed', async () => {
    await mount({ threads: [threadRecord(), threadRecord({ id: 'th_00000000000b', anchorState: 'outdated' })] });
    await click(byId('review-send-back')!);
    expect(text('review-send-back-drafts'), 'one carried, one left out').toContain('1 comment point at code that changed and is not sent');
  });

  it('raises the rung to a chosen higher rung with a reason', async () => {
    await mount();
    await click(byId('review-escalate')!);
    await chooseOption(byId('review-escalate-rung')!, 'E: Read everything');
    await setValue(byId('review-escalate-reason') as HTMLTextAreaElement, 'touches billing');
    await click(byId('review-escalate-dialog-confirm')!);
    expect(server.calls('review_escalate'), 'target rung and reason').toEqual([{ changesetId: CHANGESET, toRung: 'E', reason: 'touches billing' }]);
  });

  it('lowers the rung with a reason of ten characters, and asks a second time below the floor', async () => {
    let calls = 0;
    await mount(
      { reasons: [reasonRecord('path.migration', { minRung: 'D', hard: true })], changeset: changesetRecord({ rung: 'D', floor: 'D' }) },
      {
        review_demote: () => {
          calls += 1;
          return calls === 1 ? { committed: false, confirmToken: 'tok', expiresAt: '2026-11-21T10:02:00.000Z' } : { committed: true, changeset: changesetRecord({ rung: 'C', floor: 'C' }) };
        },
      },
    );
    await click(byId('review-demote')!);
    const confirm = byId('review-demote-dialog-confirm') as HTMLButtonElement;
    await setValue(byId('review-demote-reason') as HTMLTextAreaElement, 'too short');
    expect(confirm.disabled, 'under ten characters').toBe(true);
    await setValue(byId('review-demote-reason') as HTMLTextAreaElement, 'The migration is reviewed elsewhere');
    expect(text('review-demote-floor'), 'the hard reasons are named before the first call').toContain('path.migration');
    await click(confirm);
    expect(byId('review-demote-dialog'), 'the dialog stays for the second confirmation').not.toBeNull();
    expect(text('review-demote-floor'), 'the second step says so').toContain('Press the button again');
    await click(confirm);
    expect(server.calls('review_demote'), 'the second call carries the token').toEqual([
      { changesetId: CHANGESET, expectedRung: 'D', toRung: 'C', reason: 'The migration is reviewed elsewhere' },
      { changesetId: CHANGESET, expectedRung: 'D', toRung: 'C', reason: 'The migration is reviewed elsewhere', confirmToken: 'tok' },
    ]);
    expect(byId('review-demote-dialog'), 'closed after the commit').toBeNull();
  });

  it('shows an unreadable answer as an error with a retry', async () => {
    server = installReviewApi({ detail: detailFixture() }, { review_get: { ok: false, error: { code: 'not_found', message: 'no such changeset' } } });
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(text('review-changeset-error'), 'the message').toContain('no such changeset');
  });
});

describe('ChangesetView seen marks and drafts', () => {
  it('marks the summary read by hand and shows the mark', async () => {
    await mount();
    await click(byId('review-mark-summary')!);
    expect(server.calls('review_seen'), 'summary level, marked by hand').toEqual([{ changesetId: CHANGESET, level: 'summary', how: 'marked', summaryHash: hex(7) }]);
    expect(byId('review-summary-seen'), 'the read chip shows after the reload').not.toBeNull();
  });

  it('says that a summary changed when its mark is refused, shows the new one and marks that', async () => {
    let stale = true;
    await mount({}, { review_seen: () => (stale ? { ok: false, error: { code: 'refused', message: 'the changeset changed since you looked' } } : {}) });
    server.detail = { ...server.detail, changeset: changesetRecord({ rung: 'D' }), seen: { ...server.detail.seen, summaryHash: hex(8) } };
    await click(byId('review-mark-summary')!);
    expect(text('review-error')).toContain('the changeset changed since you looked');
    expect(text('review-rung'), 'the view reads the changeset again').toContain('Rung D');
    stale = false;
    await click(byId('review-mark-summary')!);
    expect(server.calls('review_seen').at(-1), 'the new summary').toMatchObject({ summaryHash: hex(8) });
    expect(byId('review-error'), 'the refusal is over').toBeNull();
  });

  it('marks the summary after the dwell time in view', async () => {
    vi.useFakeTimers();
    let observe: (ratio: number) => void = () => undefined;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        observe = (ratio) => callback([{ isIntersecting: true, intersectionRatio: ratio }]);
      }
      observe(): void {}
      disconnect(): void {}
    };
    await mount();
    await act(async () => observe(0.7));
    await act(async () => void vi.advanceTimersByTime(1_600));
    expect(server.calls('review_seen'), 'a dwell mark at the summary level').toEqual([{ changesetId: CHANGESET, level: 'summary', how: 'dwell', summaryHash: hex(7) }]);
  });

  it('starts the dwell time again when the rung or the reasons in view change', async () => {
    vi.useFakeTimers();
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      constructor(private readonly callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
      observe(): void {
        this.callback([{ isIntersecting: true, intersectionRatio: 0.7 }]);
      }
      disconnect(): void {}
    };
    await mount();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    server.detail = { ...server.detail, reasons: [reasonRecord('path.protected')], seen: { ...server.detail.seen, summaryHash: hex(8) } };
    server.fake.emit({ type: 'review.changed', changesetId: CHANGESET } as never);
    await act(async () => vi.advanceTimersByTimeAsync(100));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(server.calls('review_seen'), 'the new reasons have been in view for less than the dwell time').toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(server.calls('review_seen')).toEqual([{ changesetId: CHANGESET, level: 'summary', how: 'dwell', summaryHash: hex(8) }]);
  });

  it('lists the draft threads as one batch, marks one whose code is gone and deletes on request', async () => {
    const live = threadRecord({ id: 'th_00000000000a' });
    const gone = threadRecord({ id: 'th_00000000000b', anchorState: 'outdated', body: 'old comment' });
    await mount({ threads: [live, gone] });
    const rows = all('review-draft-row');
    expect(rows.map((row) => row.getAttribute('data-outdated')), 'one live and one outdated').toEqual([null, 'true']);
    expect(rows[1]!.textContent, 'the outdated one says it is not sent').toContain('Outdated, not sent');
    await click(rows[0]!.querySelector('[data-testid="review-draft-row-delete"]')!);
    expect(server.calls('review_thread'), 'a delete call').toEqual([{ action: 'delete', threadId: 'th_00000000000a' }]);
  });

  it('deletes only the draft message of a thread that was sent before', async () => {
    const sentBefore = threadRecord({ id: 'th_00000000000c', messages: [threadRecord({ state: 'sent' }).messages[0]!, { ...threadRecord().messages[0]!, id: 'tm_000000000009', body: 'A follow-up' }] });
    await mount({ threads: [sentBefore] });
    await click(all('review-draft-row')[0]!.querySelector('[data-testid="review-draft-row-delete"]')!);
    expect(server.calls('review_thread'), 'the draft message goes and the thread stays').toEqual([{ action: 'delete_message', threadId: 'th_00000000000c', messageId: 'tm_000000000009' }]);
  });

  it('shows the failure of a delete', async () => {
    await mount({ threads: [threadRecord()] }, { review_thread: { ok: false, error: { code: 'refused', message: 'the thread was sent' } } });
    await click(all('review-draft-row')[0]!.querySelector('[data-testid="review-draft-row-delete"]')!);
    expect(text('review-error'), 'the message of the refusal').toContain('the thread was sent');
  });

  it('shows hostile agent text as text everywhere in the changeset', async () => {
    const hostile = '<img src=x onerror=alert(1)>‮';
    await mount({
      files: [fileRecord(0, `src/${hostile}.ts`)],
      reasons: [reasonRecord('config.ci', { subject: hostile, evidence: { note: { untrusted: true, text: hostile } } })],
      report: reportRecord({ summary: hostile, findings: [{ ...reportRecord().findings[0]!, title: hostile, body: hostile }] }),
      changeset: changesetRecord({ claim: { source: 'result', text: hostile } }),
      checks: [checkRecord({ outputTail: hostile })],
      threads: [threadRecord({ body: hostile })],
    });
    expect(document.querySelector('img'), 'no element came from any agent string').toBeNull();
    expect(document.body.textContent, 'the override character is escaped everywhere').not.toContain('‮');
    expect(document.body.textContent, 'the escape shows').toContain('\\u{202E}');
  });
});

const FILE_ZERO = [hunkRecord(0, 0, ' keep\n-old\n+new'), hunkRecord(0, 1, ' tail\n+more', { oldStart: 40, oldLines: 1, newStart: 41, newLines: 2 })];
const FILE_ONE = [hunkRecord(1, 0, ' rule\n+added', { oldStart: 5, oldLines: 1, newStart: 5, newLines: 2 })];

const diff = () => rig.diffs.at(-1)!;
const modelFile = () => diff().models?.modified.uri;

async function keyInDiff(key: string, init: KeyboardEventInit = {}): Promise<void> {
  const container = document.querySelector('[data-testid="diff-view"]')!;
  let input = container.querySelector('textarea');
  if (input === null) {
    const editor = document.createElement('div');
    editor.className = 'editor modified';
    input = document.createElement('textarea');
    input.className = 'inputarea';
    editor.append(input);
    container.append(editor);
  }
  await act(async () => void input!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })));
}

describe('ChangesetView file list and diff', () => {
  it('shows the file list beside the diff of the first file, with the whole texts of its two sides', async () => {
    await mount({}, {}, [...FILE_ZERO, ...FILE_ONE]);
    expect(all('review-file-row').map((row) => row.getAttribute('data-file')), 'both files').toEqual(['0', '1']);
    expect(byId('review-file')!.getAttribute('data-file'), 'the first file is shown').toBe('0');
    expect(server.calls('review_file_text'), 'both sides of the first file').toEqual([
      { changesetId: CHANGESET, file: 0, side: 'old' },
      { changesetId: CHANGESET, file: 0, side: 'new' },
    ]);
    expect(rig.diffs, 'one diff editor').toHaveLength(1);
  });

  it('keeps the same diff editor when the next file is chosen and takes the focus into it', async () => {
    await mount({}, {}, [...FILE_ZERO, ...FILE_ONE]);
    const before = diff().modified.focused;
    await click(all('review-file-open')[1]!);
    expect(byId('review-file')!.getAttribute('data-file'), 'the second file').toBe('1');
    expect(modelFile(), 'its new side is in the editor').toContain('/new/1');
    expect(rig.diffs, 'the diff editor was not made again').toHaveLength(1);
    expect(diff().modified.focused, 'the focus went into the diff').toBeGreaterThan(before);
  });

  it('walks the hunks with J and K across the files, and steps over whole files with Shift+J and Shift+K', async () => {
    await mount({}, {}, [...FILE_ZERO, ...FILE_ONE]);
    await keyInDiff('j');
    expect(diff().modified.revealed.at(-1), 'the first hunk of the first file').toBe('centre:10');
    await keyInDiff('j');
    expect(diff().modified.revealed.at(-1), 'the second hunk').toBe('centre:41');
    await keyInDiff('j');
    expect(byId('review-file')!.getAttribute('data-file'), 'the next file').toBe('1');
    await keyInDiff('K', { shiftKey: true });
    expect(byId('review-file')!.getAttribute('data-file'), 'the previous file').toBe('0');
    await keyInDiff('J', { shiftKey: true });
    expect(byId('review-file')!.getAttribute('data-file'), 'the next file again').toBe('1');
    await keyInDiff('k');
    expect(byId('review-file')!.getAttribute('data-file'), 'a hunk back is the last hunk of the first file').toBe('0');
    expect(diff().modified.revealed.at(-1), 'and it is shown').toBe('centre:41');
  });

  it('starts J at the first hunk of the file that is shown, and goes nowhere at the last hunk', async () => {
    await mount({}, {}, [...FILE_ZERO, ...FILE_ONE]);
    await click(all('review-file-open')[1]!);
    await keyInDiff('j');
    expect(diff().modified.revealed.at(-1), 'the first hunk of the second file').toBe('centre:5');
    await keyInDiff('j');
    expect(byId('review-file')!.getAttribute('data-file'), 'no step past the last hunk').toBe('1');
    await keyInDiff('k');
    await keyInDiff('k');
    await keyInDiff('k');
    expect(byId('review-file')!.getAttribute('data-file'), 'no step before the first hunk').toBe('0');
  });

  it('jumps to the next unseen hunk across the files with N', async () => {
    await mount({ seenHunks: [FILE_ZERO[0]!.hunkHash, FILE_ZERO[1]!.hunkHash] }, {}, [...FILE_ZERO, ...FILE_ONE]);
    await keyInDiff('n');
    expect(byId('review-file')!.getAttribute('data-file'), 'the file with the unseen hunk').toBe('1');
    expect(diff().modified.revealed.at(-1), 'its hunk').toBe('centre:5');
  });

  it('steps with the toolbar buttons too', async () => {
    await mount({}, {}, [...FILE_ZERO, ...FILE_ONE]);
    await click(byId('review-next-hunk')!);
    expect(diff().modified.revealed.at(-1), 'next hunk').toBe('centre:10');
    await click(byId('review-next-file')!);
    expect(byId('review-file')!.getAttribute('data-file'), 'next file').toBe('1');
    await click(byId('review-previous-file')!);
    expect(byId('review-file')!.getAttribute('data-file'), 'previous file').toBe('0');
    await click(byId('review-previous-hunk')!);
    expect(byId('review-file')!.getAttribute('data-file'), 'nothing before the first hunk').toBe('0');
  });

  it('switches the layout and the collapse of unchanged lines, from the toolbar and from the keys', async () => {
    await mount({}, {}, FILE_ZERO);
    expect(diff().options, 'the settings of the profile').toMatchObject({ renderSideBySide: true, hideUnchangedRegions: { enabled: true } });
    await click(byId('review-layout-inline')!);
    expect(diff().options['renderSideBySide'], 'inline').toBe(false);
    await keyInDiff('v');
    expect(diff().options['renderSideBySide'], 'V brings side by side back').toBe(true);
    await click(byId('review-collapse')!);
    expect(diff().options['hideUnchangedRegions'], 'expanded').toMatchObject({ enabled: false });
    await keyInDiff('u');
    expect(diff().options['hideUnchangedRegions'], 'U collapses again').toMatchObject({ enabled: true });
  });

  it('reads the layout from the settings of the profile', async () => {
    const editor = { fontSize: 13, lineHeight: 18, wordWrapCode: 'off', maxModels: 20, reviewSideBySide: false, reviewCollapseUnchanged: false };
    await mount({}, { editor_settings: { editor, review: { dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 } } } }, FILE_ZERO);
    expect(diff().options, 'inline and expanded as the profile says').toMatchObject({ renderSideBySide: false, hideUnchangedRegions: { enabled: false } });
  });

  it('falls back to the defaults when the settings cannot be read', async () => {
    await mount({}, { editor_settings: { ok: false, error: { code: 'failed', message: 'no settings' } } }, FILE_ZERO);
    expect(diff().options, 'side by side and collapsed').toMatchObject({ renderSideBySide: true, hideUnchangedRegions: { enabled: true } });
  });

  it('shows the file a finding names from the report with "Show in file"', async () => {
    await mount({ report: reportRecord({ findings: [{ ...reportRecord().findings[0]!, fileIdx: 1 }] }) }, {}, [...FILE_ZERO, ...FILE_ONE]);
    await click(byId('review-finding-open')!);
    expect(byId('review-file')!.getAttribute('data-file'), 'the file of the finding').toBe('1');
  });

  it('says so when there is no file to show', async () => {
    await mount({ files: [] });
    expect(byId('review-no-files')!.textContent, 'no files').toContain('changes no file');
  });
});

describe('ChangesetView rung D and E', () => {
  it('lists the flagged files only at rung D while any file is flagged, and every file when the filter is turned off', async () => {
    await mount({ changeset: changesetRecord({ rung: 'D' }), reasons: [reasonRecord('config.ci', { subject: 'src/rules.ts' })] }, {}, [...FILE_ZERO, ...FILE_ONE]);
    expect(all('review-file-row').map((row) => row.getAttribute('data-file')), 'the flagged file only').toEqual(['1']);
    expect(byId('review-file')!.getAttribute('data-file'), 'and it is the one shown').toBe('1');
    await click(byId('review-flagged-only')!);
    expect(all('review-file-row'), 'every file').toHaveLength(2);
  });

  it('lists every file at rung D when none is flagged', async () => {
    await mount({ changeset: changesetRecord({ rung: 'D' }), reasons: [] }, {}, [...FILE_ZERO, ...FILE_ONE]);
    expect(all('review-file-row'), 'both files').toHaveLength(2);
  });

  it('walks line by line at rung E: the header gives the place and what is unseen, and the walk can be left', async () => {
    await mount({ changeset: changesetRecord({ rung: 'E' }) }, {}, [...FILE_ZERO, ...FILE_ONE]);
    expect(text('review-walk'), 'before the first step').toBe('3 steps in the walk. Not seen: 3 hunks.');
    await keyInDiff('j');
    expect(text('review-walk'), 'the first step').toBe('Step 1 of 3. Not seen: 3 hunks.');
    expect(diff().options['hideUnchangedRegions'], 'unchanged lines stay collapsed').toMatchObject({ enabled: true });
    expect((byId('review-collapse') as HTMLButtonElement).disabled, 'and cannot be expanded').toBe(true);
    await click(byId('review-walk-switch')!);
    expect(byId('review-walk'), 'the header is gone once the walk is left').toBeNull();
    expect((byId('review-collapse') as HTMLButtonElement).disabled, 'collapse is free again').toBe(false);
  });

  it('keeps unchanged lines collapsed in the walk even when the profile expands them', async () => {
    const editor = { fontSize: 13, lineHeight: 18, wordWrapCode: 'off', maxModels: 20, reviewSideBySide: true, reviewCollapseUnchanged: false };
    await mount({ changeset: changesetRecord({ rung: 'E' }) }, { editor_settings: { editor, review: { dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 } } } }, FILE_ZERO);
    expect(diff().options['hideUnchangedRegions'], 'collapsed for the walk').toMatchObject({ enabled: true });
    await click(byId('review-walk-switch')!);
    expect(diff().options['hideUnchangedRegions'], 'expanded as the profile says once the walk is left').toMatchObject({ enabled: false });
  });

  it('starts the walk at rung E only, and starts it when the rung is raised to E', async () => {
    await mount({}, {}, FILE_ZERO);
    expect([byId('review-walk'), byId('review-walk-switch')], 'no walk at rung C').toEqual([null, null]);
    server.detail = { ...server.detail, changeset: changesetRecord({ rung: 'E' }) };
    server.fake.emit({ type: 'review.changed', changesetId: CHANGESET } as never);
    await flush();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(byId('review-walk'), 'the walk starts on its own').not.toBeNull();
  });

  it('says that the stored data of a changeset cannot be read, and leaves Reject', async () => {
    await mount({ changeset: changesetRecord({ rung: 'E' }), reasons: [reasonRecord('data.unreadable', { minRung: 'E', hard: true })] }, {}, FILE_ZERO);
    expect(['review-accept', 'review-send-back', 'review-reject'].map((id) => (byId(id) as HTMLButtonElement).disabled), 'accept, send back, reject').toEqual([true, true, false]);
    expect(text('review-action-hint'), 'what the user can do').toContain('Reject it, or write to the agent');
  });

  it('keeps Accept off at rung E until every file is seen and says so', async () => {
    await mount({ changeset: changesetRecord({ rung: 'E' }) }, {}, FILE_ZERO);
    expect((byId('review-accept') as HTMLButtonElement).disabled, 'accept waits for the marks').toBe(true);
    expect(text('review-action-hint'), 'the reason').toContain('every hunk and every file');
  });
});

describe('ChangesetView changes since the previous changeset', () => {
  const PREVIOUS = 'cs_0000000000000000';

  it('reads the previous changeset and puts its new side on the old side of the diff', async () => {
    await mount({ changeset: changesetRecord({ supersedes: PREVIOUS }) }, {}, FILE_ZERO);
    server.others[PREVIOUS] = detailFixture({ changeset: changesetRecord({ id: PREVIOUS, state: 'superseded' }), files: [fileRecord(3, 'src/form.ts')] });
    await openDiffMenu(0);
    await flush();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(server.calls('review_get').some((input) => (input as { changesetId?: string }).changesetId === PREVIOUS), 'the previous changeset was asked for').toBe(true);
    expect(server.calls('review_file_text').at(-2), 'the old side is the new side of the same path in the previous changeset').toEqual({ changesetId: PREVIOUS, file: 3, side: 'new' });
    expect(byId('review-since-chip'), 'the view says it shows changes since the previous changeset').not.toBeNull();
    const items = await openMenu();
    expect(items[0]!.textContent, 'the same entry turns it off').toBe('Show the changes of this changeset');
  });

  it('cannot compare when the changeset replaced nothing', async () => {
    await mount({}, {}, FILE_ZERO);
    const items = await openMenu();
    expect(items[0]!.getAttribute('aria-disabled') ?? items[0]!.getAttribute('data-disabled'), 'disabled').toBe('true');
  });
});

const openMenu = () => openMenuOf(byId('review-diff-menu')!);
async function openDiffMenu(index: number): Promise<void> {
  const items = await openMenu();
  await click(items[index]!);
}

describe('ChangesetView menu actions', () => {
  it('marks a file without hunks seen from the menu', async () => {
    await mount({ files: [fileRecord(0, 'logo.png', { kind: 'binary' })] }, {}, []);
    await openDiffMenu(2);
    expect(server.calls('review_seen'), 'a file level mark').toEqual([{ changesetId: CHANGESET, level: 'file', how: 'marked', file: 0 }]);
  });

  it('cannot mark a file that has hunks from the menu', async () => {
    await mount({}, {}, FILE_ZERO);
    const items = await openMenu();
    expect(items[2]!.getAttribute('aria-disabled') ?? items[2]!.getAttribute('data-disabled'), 'a file with hunks is marked by its hunks').toBe('true');
  });

  it('shows why the file pane could not open', async () => {
    await mount({}, { layout_get: { ok: false, error: { code: 'failed', message: 'the layout is not available' } } }, FILE_ZERO);
    await openDiffMenu(1);
    expect(text('review-error'), 'the failure shows').toContain('the layout is not available');
  });
});

describe('ChangesetView edits in the worktree', () => {
  const edit = (path: string, createdAt: string) => ({ id: `ue_${path}`, swarmId: 'sw1', agent: 'worker', path, beforeBlob: null, afterBlob: hex(3, 40), createdAt, mentionedIn: null });

  it('shows the chip for a file the user saved and a notice that edits after the capture are not in the changeset', async () => {
    server = installReviewApi({ detail: detailFixture(), hunks: FILE_ZERO });
    server.edits.push(edit('src/form.ts', '2026-11-21T11:00:00.000Z'), edit('src/old.ts', '2026-11-21T09:00:00.000Z'));
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(byId('review-file-edited'), 'the chip on the file the user saved').not.toBeNull();
    expect(text('review-user-edits'), 'the notice names the file saved after the capture').toContain('src/form.ts');
    expect(text('review-user-edits'), 'and not a file saved before it').not.toContain('src/old.ts');
  });

  it('asks before Accept names the files that stay in the worktree, and accepts when confirmed', async () => {
    server = installReviewApi({ detail: detailFixture({ report: reportRecord({ verdict: 'accept', findings: [] }) }), hunks: FILE_ZERO });
    server.edits.push(edit('src/<b>form</b>.ts', '2026-11-21T11:00:00.000Z'));
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    await click(byId('review-accept')!);
    expect(server.calls('review_accept'), 'nothing is accepted before the answer').toEqual([]);
    expect(text('review-accept-edits-files'), 'the file as text').toContain('src/<b>form</b>.ts');
    expect(document.querySelector('b'), 'no element came from the path').toBeNull();
    await click(byId('review-accept-edits-dialog-confirm')!);
    expect(server.calls('review_accept'), 'accepted after the confirmation').toHaveLength(1);
  });

  it('asks also about a file that was saved after the view opened', async () => {
    server = installReviewApi({ detail: detailFixture({ report: reportRecord({ verdict: 'accept', findings: [] }) }), hunks: FILE_ZERO });
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(byId('review-user-edits')).toBeNull();
    server.edits = [edit('src/form.ts', '2026-11-21T11:00:00.000Z')];
    await click(byId('review-accept')!);
    expect(server.calls('review_accept'), 'nothing is accepted before the answer').toEqual([]);
    expect(text('review-accept-edits-files')).toContain('src/form.ts');
  });

  it('asks about the files that it knows when they cannot be read again', async () => {
    server = installReviewApi({ detail: detailFixture({ report: reportRecord({ verdict: 'accept', findings: [] }) }), hunks: FILE_ZERO });
    server.edits.push(edit('src/form.ts', '2026-11-21T11:00:00.000Z'));
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    server.fake.respond('file_user_edits', { ok: false, error: { code: 'failed', message: 'the database is busy' } });
    server.detail = { ...server.detail, changeset: { ...server.detail.changeset, updatedAt: '2026-11-21T12:00:00.000Z' } };
    server.fake.emit({ type: 'review.changed', changesetId: CHANGESET, swarmId: 'sw1', agent: 'worker', state: 'awaiting_human', rung: 'C' });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(server.calls('file_user_edits'), 'read again for the changed changeset').toHaveLength(2);
    await click(byId('review-accept')!);
    expect(server.calls('review_accept'), 'nothing is accepted before the answer').toEqual([]);
    expect(text('review-accept-edits-files')).toContain('src/form.ts');
  });

  it('shows the paths of the edits as text with the hidden characters escaped, in the notice and in the question before Accept', async () => {
    server = installReviewApi({ detail: detailFixture({ report: reportRecord({ verdict: 'accept', findings: [] }) }), hunks: FILE_ZERO });
    server.edits.push(edit('src/a\u202Eb.ts', '2026-11-21T11:00:00.000Z'));
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(text('review-user-edits'), 'the notice shows an escape').toContain('src/a\\u{202E}b.ts');
    expect(text('review-user-edits'), 'and not the character').not.toContain('\u202E');
    await click(byId('review-accept')!);
    expect(text('review-accept-edits-files'), 'the question shows an escape').toContain('src/a\\u{202E}b.ts');
    expect(text('review-accept-edits-files'), 'and not the character').not.toContain('\u202E');
  });

  it('shows no notice for edits saved before the capture or on a closed changeset', async () => {
    server = installReviewApi({ detail: detailFixture({ changeset: changesetRecord({ state: 'superseded' }) }), hunks: FILE_ZERO });
    server.edits.push(edit('src/form.ts', '2026-11-21T11:00:00.000Z'));
    rendered = await render(createElement(ChangesetView, { changesetId: CHANGESET, onBack, onOpenChangeset }));
    await flush();
    expect(byId('review-user-edits'), 'a superseded changeset takes no decision').toBeNull();
  });

  it('shows no chip when the edits cannot be read', async () => {
    await mount({}, { file_user_edits: { ok: false, error: { code: 'failed', message: 'no files module' } } }, FILE_ZERO);
    expect([byId('review-file-edited'), byId('review-user-edits')], 'nothing to show').toEqual([null, null]);
  });
});

describe('ChangesetView on a merged changeset', () => {
  it('offers no comment, mark or composer control, and no Accept, while it shows the threads and the seen state', async () => {
    const merged = changesetRecord({ state: 'accepted', mergedCommit: 'c'.repeat(40) });
    await mount({ changeset: merged, threads: [threadRecord({ state: 'sent' })] }, {}, FILE_ZERO);
    const controls = ['review-comment-changeset', 'review-comment-file', 'review-mark-hunk', 'review-mark-summary', 'review-thread-reply', 'review-thread-resolve', 'review-thread-text'];
    expect(controls.filter((id) => document.querySelector(`[data-testid="${id}"]`) !== null), 'no control that changes the review').toEqual([]);
    expect((byId('review-accept') as HTMLButtonElement).disabled, 'no decision on merged work').toBe(true);
    expect(byId('review-merged'), 'the state shows').not.toBeNull();
    await keyInDiff('c');
    expect(document.querySelector('[data-testid="review-thread-composer"]'), 'the key C opens no composer').toBeNull();
  });
});

describe('ChangesetView comments on the changeset', () => {
  it('creates a changeset thread from the summary and lists it', async () => {
    await mount({}, {}, FILE_ZERO);
    await click(byId('review-comment-changeset')!);
    const box = byId('review-thread-text') as HTMLTextAreaElement;
    await setValue(box, 'Where are the tests?');
    await act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await flush();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(server.calls('review_thread')[0], 'a thread on the whole changeset').toEqual({ action: 'create', changesetId: CHANGESET, anchor: { level: 'changeset' }, body: 'Where are the tests?' });
    expect(byId('review-changeset-threads')!.textContent, 'the thread shows after the reload').toContain('Where are the tests?');
    expect(all('review-draft-row'), 'it is in the batch of drafts').toHaveLength(1);
  });

  it('shows the failure of the creation in the composer', async () => {
    await mount({}, { review_thread: { ok: false, error: { code: 'refused', message: 'The changeset is superseded' } } }, FILE_ZERO);
    await click(byId('review-comment-changeset')!);
    const box = byId('review-thread-text') as HTMLTextAreaElement;
    await setValue(box, 'Too late');
    await act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await flush();
    expect(byId('review-changeset-threads')!.textContent, 'the refusal shows').toContain('The changeset is superseded');
  });
});

describe('ChangesetView reloads', () => {
  const REFUSED = { ok: false, error: { code: 'failed', message: 'the database is busy' } };
  const changed = async (): Promise<void> => {
    server.fake.emit({ type: 'review.changed', changesetId: CHANGESET, swarmId: 'sw1', agent: 'worker', state: 'awaiting_human', rung: 'C' });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
  };
  /** `review_get` that fails while `fails` names the read: the changeset, or its hunks. */
  const flaky = (fails: { read?: 'changeset' | 'hunks' }) => ({
    review_get: (input: unknown) => {
      const hunks = (input as { hunks?: boolean }).hunks === true;
      if (fails.read === (hunks ? 'hunks' : 'changeset')) return REFUSED;
      return hunks ? { ...server.detail, hunks: server.hunks } : server.detail;
    },
  });

  it('keeps an open dialog and a comment box with their text when a reload fails, says why, and reads again on demand', async () => {
    const fails: { read?: 'changeset' } = {};
    await mount({}, flaky(fails), FILE_ZERO);
    await click(byId('review-comment-changeset')!);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'Half a thought');
    await click(byId('review-reject')!);
    await setValue(byId('review-reject-reason') as HTMLTextAreaElement, 'Not what I asked');
    fails.read = 'changeset';
    await changed();
    expect((byId('review-reject-reason') as HTMLTextAreaElement | null)?.value, 'the reason stays').toBe('Not what I asked');
    expect((byId('review-thread-text') as HTMLTextAreaElement | null)?.value, 'the comment stays').toBe('Half a thought');
    expect(text('review-stale'), 'the view says that it may be out of date').toContain('the database is busy');
    delete fails.read;
    server.detail = { ...server.detail, changeset: changesetRecord({ rung: 'D' }) };
    await click(byId('review-read-again')!);
    expect(byId('review-stale'), 'up to date again').toBeNull();
    expect(text('review-rung'), 'what the reload read').toContain('Rung D');
  });

  it('keeps the diff when its hunks cannot be read again, and says so also when they were never read', async () => {
    const fails: { read?: 'hunks' } = {};
    await mount({}, flaky(fails), FILE_ZERO);
    fails.read = 'hunks';
    await changed();
    expect(byId('diff-view'), 'the diff stays').not.toBeNull();
    expect(text('review-stale')).toContain('the database is busy');
    await rendered!.unmount();
    await mount({}, flaky(fails), FILE_ZERO);
    expect(text('review-stale'), 'a file without its hunks is not shown as complete').toContain('the database is busy');
  });

  it('says that the previous changeset could not be read only while the user compares with it, and keeps comparing with what it read', async () => {
    const PREVIOUS = 'cs_0000000000000009';
    const previous = detailFixture({ changeset: changesetRecord({ id: PREVIOUS, state: 'superseded' }), files: [fileRecord(3, 'src/form.ts')] });
    let failing = true;
    await mount({ changeset: changesetRecord({ supersedes: PREVIOUS }) }, {
      review_get: (input: unknown) => ((input as { changesetId: string }).changesetId === CHANGESET ? { ...server.detail, hunks: server.hunks } : failing ? REFUSED : previous),
    }, FILE_ZERO);
    expect(byId('review-stale'), 'nothing is missing').toBeNull();
    await openDiffMenu(0);
    await flush();
    expect(text('review-stale')).toContain('the database is busy');
    const reads = server.calls('review_get').length;
    await click(byId('review-read-again')!);
    expect(server.calls('review_get').slice(reads), 'the previous changeset is read again too').toContainEqual({ changesetId: PREVIOUS });
    await openDiffMenu(0);
    expect(byId('review-stale'), 'the user does not compare').toBeNull();
    failing = false;
    await openDiffMenu(0);
    await changed();
    expect(byId('review-since-chip'), 'the comparison shows').not.toBeNull();
    failing = true;
    await changed();
    expect(byId('review-since-chip'), 'the comparison stays').not.toBeNull();
    expect(text('review-stale')).toContain('the database is busy');
  });

  it('shows a reply of the agent that arrives while the changeset is open, on the event of a thread', async () => {
    const asked = threadRecord({ level: 'changeset', state: 'sent' });
    await mount({ threads: [asked] }, {}, FILE_ZERO);
    expect(text('review-changeset-threads'), 'no reply yet').not.toContain('Trimmed it');
    const reply = { id: 'tm_000000000009', author: 'agent' as const, sessionId: 'session-worker', body: 'Trimmed it', replyState: 'done' as const, state: 'received' as const, sentIn: null, createdAt: '2026-11-21T10:05:00.000Z' };
    server.detail = { ...server.detail, threads: [{ ...asked, messages: [...asked.messages, reply] }] };
    server.fake.emit({ type: 'review.thread', changesetId: CHANGESET, threadId: asked.id, state: 'open' } as never);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    const messages = [...document.querySelectorAll('[data-testid="review-thread-message"]')].map((node) => node.textContent ?? '');
    expect(messages.some((message) => message.includes('Trimmed it')), 'the reply shows after the event').toBe(true);
  });
});
