import { useCallback, useEffect, useMemo, useState } from 'react';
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
  const [all, setAll] = useState<NotePreview>();
  const [single, setSingle] = useState<NotePreview>();
  const [failure, setFailure] = useState<string>();
  const titles = useSessionTitles();
  const allIds = useMemo(() => idsOf('all', proposals), [proposals]);
  const ids = useMemo(() => idsOf(selected, proposals), [selected, proposals]);
  const allKey = allIds.join(',');
  const idKey = ids.join(',');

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
    } else setFailure(result.message);
  }, []);

  // The preview of all pending proposals gives each row its marks; the preview of the selection is what the diff shows.
  useEffect(() => {
    let live = true;
    void read(allIds, setAll, () => live);
    return () => {
      live = false;
    };
  }, [allKey, note.revision, read]);

  useEffect(() => {
    let live = true;
    if (selected === 'all') setSingle(undefined);
    else void read(ids, setSingle, () => live);
    return () => {
      live = false;
    };
  }, [selected, idKey, note.revision, read]);

  const preview = selected === 'all' ? all : single;

  const decide = useCallback(
    async (decided: readonly string[], decision: 'accept' | 'reject'): Promise<void> => {
      if (decided.length === 0) return;
      // The revision is the one of the diff on screen: every preview of a note shares the text it was read against, so a note that
      // moved on since refuses the decision, whichever row the user decides on.
      const revision = (preview ?? all)?.revision;
      if (revision === undefined) {
        setFailure('The changes could not be read. Try again.');
        return;
      }
      const result = await decideProposals(decided, decision, revision);
      setFailure(result.ok ? undefined : result.message);
      onDecided();
    },
    [all, preview, onDecided],
  );

  return (
    <>
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="note-proposal-failure">
          {failure}
        </Notice>
      )}
      <ProposalView note={note} proposals={proposals} preview={preview} marksFrom={all} selected={selected} onSelect={setSelected} onDecide={(decided, decision) => void decide(decided, decision)} sessionTitles={titles} />
    </>
  );
}
