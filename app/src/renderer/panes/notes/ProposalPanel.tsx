import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import type { Note, NotePreview, NoteProposal } from '../../../core/notes/types';
import type { TreeNode } from '../../../core/tree/types';
import { Notice } from '../../ui/Notice';
import { callCommand, unwrapList } from './commandCall';
import { decideProposals, previewProposals } from './noteApi';
import { idsOf, listedProposals } from './proposalModel';
import { ProposalView } from './ProposalView';

/** The titles of the sessions in the tree, by session id; a session's title is data and shows escaped. */
function useSessionTitles(): Readonly<Record<string, string>> {
  const [titles, setTitles] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => {
    let live = true;
    void callCommand('ui_list_tree').then((result) => {
      if (!live || !result.ok) return;
      const next: Record<string, string> = {};
      for (const node of unwrapList<TreeNode>(result.value, 'nodes')) if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION) next[node.surfaceId] = node.title;
      setTitles(next);
    });
    return () => {
      live = false;
    };
  }, []);
  return titles;
}

/**
 * The merge view of a note with its selection and its decisions: it reads the preview of the selected proposals, and an accept or
 * a reject carries the revision that preview was read against, so a note that moved on refuses the decision and the view reads again.
 */
export function ProposalPanel({ note, proposals, onDecided }: { readonly note: Note; readonly proposals: readonly NoteProposal[]; onDecided(): void }) {
  const [selected, setSelected] = useState<'all' | string>('all');
  const [allLoaded, setAll] = useState<{ key: string; value: NotePreview }>();
  const [singleLoaded, setSingle] = useState<{ key: string; value: NotePreview }>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const deciding = useRef(false);
  const [failure, setFailure] = useState<string>();
  const titles = useSessionTitles();
  const allIds = useMemo(() => idsOf('all', proposals), [proposals]);
  const ids = useMemo(() => idsOf(selected, proposals), [selected, proposals]);
  const allKey = allIds.join(',');
  const idKey = ids.join(',');
  const allVersion = JSON.stringify([allKey, note.revision]);
  const singleVersion = JSON.stringify([selected, allKey, idKey, note.revision]);
  const strict = proposals.some(proposal => proposal.preferences) || allLoaded?.value.preferences === true || singleLoaded?.value.preferences === true;
  const all = !strict || allLoaded?.key === allVersion ? allLoaded?.value : undefined;
  const single = !strict || singleLoaded?.key === singleVersion ? singleLoaded?.value : undefined;

  // A selected proposal that left the list (decided, or pruned) hands the selection back to "All".
  useEffect(() => {
    if (selected !== 'all' && !listedProposals(proposals).some((proposal) => proposal.id === selected)) setSelected('all');
  }, [selected, proposals]);

  const read = useCallback(async (wanted: readonly string[], set: (preview: NotePreview | undefined) => void, live: () => boolean): Promise<void> => {
    if (wanted.length === 0) {
      set(undefined);
      return;
    }
    const result = await previewProposals(wanted);
    if (!live()) return;
    if (result.ok) {
      set(result.value);
      setFailure(undefined);
    } else { if (strict) set(undefined); setFailure(result.message); }
  }, [strict]);

  // The preview of all pending proposals gives each row its marks; the preview of the selection is what the diff shows.
  useEffect(() => {
    let live = true;
    void read(allIds, value => setAll(value === undefined ? undefined : { key: allVersion, value }), () => live);
    return () => {
      live = false;
    };
  }, [allKey, note.revision, refresh, read]);

  useEffect(() => {
    let live = true;
    if (selected === 'all') setSingle(undefined);
    else void read(ids, value => setSingle(value === undefined ? undefined : { key: singleVersion, value }), () => live);
    return () => {
      live = false;
    };
  }, [selected, idKey, allKey, note.revision, refresh, read]);

  const preview = selected === 'all' ? all : single;

  const decide = useCallback(
    async (decided: readonly string[], decision: 'accept' | 'reject'): Promise<void> => {
      if (decided.length === 0 || deciding.current) return;
      if (strict && decision === 'accept' && (!preview?.digest || preview.revision !== note.revision || JSON.stringify(preview.proposals.map(p => p.proposalId)) !== JSON.stringify(decided))) {
        setFailure('Read the complete selected change first.');
        return;
      }
      const revision = decision === 'reject' ? note.revision : strict ? preview?.revision : (preview ?? all)?.revision;
      if (revision === undefined) {
        setFailure('The changes could not be read. Try again.');
        return;
      }
      deciding.current = true;
      setBusy(true);
      try {
        const result = await decideProposals(decided, decision, revision, strict && decision === 'accept' ? preview?.digest : undefined);
        setFailure(result.ok ? undefined : result.message);
        if (strict) { setAll(undefined); setSingle(undefined); setRefresh(value => value + 1); }
        onDecided();
      } finally { deciding.current = false; setBusy(false); }
    },
    [all, preview, onDecided, strict, note.revision],
  );

  return (
    <>
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="note-proposal-failure">
          {failure}
        </Notice>
      )}
      <ProposalView busy={busy} note={note} proposals={proposals} preview={preview} marksFrom={all} selected={selected} onSelect={setSelected} onDecide={(decided, decision) => void decide(decided, decision)} sessionTitles={titles} />
    </>
  );
}
