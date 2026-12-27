import { useEffect, useState } from 'react';
import { TRANSCRIPT_PAGE_SIZE, type TranscriptCursor, type TranscriptEntry } from '../../../core/agents/view';
import { Button } from '../../ui/Button';
import { plainText } from '../review/plainText';
import { api } from '../../api';

interface TranscriptAnswer {
  readonly available: boolean;
  readonly entries: readonly TranscriptEntry[];
  readonly truncated: boolean;
  readonly previous?: TranscriptCursor;
  readonly summary?: string | null;
}

/** A transcript as plain text, read-only. Never a terminal and never `--resume` (0027 section 4). */
export function TranscriptView({ sessionId, agentKey }: { readonly sessionId: string; readonly agentKey: string }) {
  const [before, setBefore] = useState<TranscriptCursor>();
  const [page, setPage] = useState(0);
  useEffect(() => { setBefore(undefined); setPage(0); }, [sessionId, agentKey]);
  const [answer, setAnswer] = useState<TranscriptAnswer | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>();
  useEffect(() => {
    let current = true;
    setAnswer(undefined);
    setFailure(undefined);
    let running = false;
    let queued = false;
    /** One read at a time, so its answer is the newest one; a change during a read asks for another. */
    const refresh = (): void => {
      if (running) { queued = true; return; }
      running = true;
      void api().invoke<TranscriptAnswer>('agents_transcript', { sessionId, agentKey, ...(before === undefined ? {} : { before }) }).then((result) => {
        if (!current) return;
        setFailure(result.ok ? undefined : result.error.message);
        if (result.ok) setAnswer(result.value);
      }).catch(() => { if (current) setFailure('The transcript could not be loaded.'); }).finally(() => {
        running = false;
        if (current && queued) { queued = false; refresh(); }
      });
    };
    refresh();
    const off = api().subscribe(event => { if (event.type === 'agents.changed') refresh(); });
    return () => { current = false; off(); };
  }, [sessionId, agentKey, before]);

  if (failure !== undefined) return <p className="transcript-status" role="alert">{plainText(failure)}</p>;
  if (!answer) return <p className="transcript-status">Loading transcript</p>;
  if (!answer.available) {
    return (
      <div className="transcript-status" data-testid="transcript-removed">
        <p>transcript removed</p>
        {answer.summary ? <p className="transcript-summary">{plainText(answer.summary, { multiline: true })}</p> : null}
      </div>
    );
  }
  return (
    <div className="transcript" data-testid="transcript-view" role="log" aria-label="Transcript">
      {answer.truncated && <p className="transcript-status">Earlier entries are omitted from this page.</p>}
      {answer.previous !== undefined && <Button onClick={() => { setBefore(answer.previous); setPage(0); }}>Read earlier entries</Button>}
      {before !== undefined && <Button onClick={() => { setBefore(undefined); setPage(0); }}>Latest entries</Button>}
      {page > 0 && <Button onClick={() => setPage(page - 1)}>Previous entries</Button>}
      {(page + 1) * TRANSCRIPT_PAGE_SIZE < answer.entries.length && <Button onClick={() => setPage(page + 1)}>More entries ({answer.entries.length - (page + 1) * TRANSCRIPT_PAGE_SIZE} omitted)</Button>}
      {answer.entries.slice(page * TRANSCRIPT_PAGE_SIZE, (page + 1) * TRANSCRIPT_PAGE_SIZE).map((entry, index) => (
        <pre key={index} className="transcript-entry" data-role={entry.role}>
          <span className="transcript-role">{entry.role}</span>
          {plainText(entry.text, { multiline: true })}
        </pre>
      ))}
    </div>
  );
}
