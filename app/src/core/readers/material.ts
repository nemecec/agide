import { join } from 'node:path';
import type { BrowserService } from '../browser/types';
import { recognize } from '../browser/recognize';
import { launchSourceOf } from '../proposals/launchSource';
import type { SessionId } from '../session/types';
import { locateTranscript } from '../summary/transcriptLocation';
import { readSummaryInput } from '../summary/transcriptInput';
import { parseTaskSource } from '../tasks/parseSource';
import { TaskStartError, type PullRequestReader } from '../tasks/types';
import type { FetchMaterial, ReaderMaterial } from './types';

export function createFetchMaterial(deps: {
  readonly pullRequests: (signal: AbortSignal) => Pick<PullRequestReader, 'read'>;
  readonly readerText: BrowserService['readerText'];
  readonly claudeDir: (sessionId: SessionId) => string | undefined;
  readonly forkOf: (sessionId: SessionId) => SessionId | undefined;
  readonly log: (message: string) => void;
}): FetchMaterial {
  return async (source, reader, signal) => {
    const cancelled = { ok: false, code: 'cancelled' } as const;
    if (signal.aborted) return cancelled;
    const fetch = async (): Promise<Awaited<ReturnType<FetchMaterial>>> => {
      try {
        let material: ReaderMaterial;
        if (source.kind === 'pull-request') {
          const parsed = parseTaskSource(source.ref);
          if (parsed.kind !== 'pull-request') return { ok: false, code: 'source_unreadable' };
          const pr = await deps.pullRequests(signal).read(parsed);
          material = { text: [pr.body, ...pr.files, pr.title, pr.state, pr.headRefName, pr.baseRefName].join('\n'), truncated: false, readRef: `${parsed.owner}/${parsed.repo}#${parsed.number}` };
        } else if (source.kind === 'tab') {
          const page = await deps.readerText(source.leafId, reader, signal);
          if (!page.ok) return page;
          const object = recognize(page.url);
          const site = object?.service === 'jira' && object.kind === 'issue' ? new URL(page.url).hostname : undefined;
          const ref = object && (object.kind === 'pull_request' || (object.service === 'jira' && object.kind === 'issue')) && launchSourceOf({ source: object.id, ...(site === undefined ? {} : { site }) }) !== undefined ? object.id : undefined;
          material = { text: page.text, truncated: false, ...(ref === undefined ? {} : { readRef: ref }), page: { service: page.service, ...(ref === undefined || site === undefined ? {} : { site }) } };
        } else {
          const dir = deps.claudeDir(source.sessionId);
          if (dir === undefined) return { ok: false, code: 'no_material' };
          let path = locateTranscript(dir, source.sessionId);
          if (path === undefined) {
            const fork = deps.forkOf(source.sessionId);
            if (fork !== undefined) path = locateTranscript(dir, fork);
          }
          if (path === undefined) return { ok: false, code: 'no_material' };
          const input = readSummaryInput(path, join(dir, 'projects'));
          material = { text: input.text, truncated: input.cut };
        }
        return material.text.trim() === '' ? { ok: false, code: 'no_material' } : { ok: true, material };
      } catch (error) {
        deps.log(error instanceof Error ? error.message : String(error));
        return { ok: false, code: error instanceof TaskStartError && error.code === 'gh_not_signed_in' ? 'gh_not_signed_in' : 'source_unreadable' };
      }
    };
    let abort: (() => void) | undefined;
    const ended = new Promise<typeof cancelled>(resolve => {
      abort = () => resolve(cancelled);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const work = fetch();
      const result = await (source.kind === 'pull-request' ? work : Promise.race([work, ended]));
      return signal.aborted ? cancelled : result;
    } finally { if (abort) signal.removeEventListener('abort', abort); }
  };
}
