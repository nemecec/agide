import { useEffect, useState } from 'react';
import type { TreeNode } from '../../../core/tree/types';
import { useAssistant, callAssistant } from '../../panes/assistant/assistantStore';
import { callCommand, unwrapList } from '../../panes/notes/commandCall';
import { plainText } from '../../panes/review/plainText';
import { DialogContent } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';

export function RemoveAssistantDialog({ onClose }: { onClose: () => void }) {
  const { view } = useAssistant();
  const [nodes, setNodes] = useState<readonly TreeNode[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => { void callCommand('ui_list_tree').then(result => { if (result.ok) setNodes(unwrapList<TreeNode>(result.value, 'nodes')); else setProblem(result.message); }); }, []);
  const note = nodes.find(node => node.kind === 'leaf' && node.surfaceId === view?.state.preferencesNoteId);
  async function remove() {
    setBusy(true);
    setProblem(undefined);
    const result = await callAssistant('assistant_disable', { remove: true });
    if (result.ok) onClose();
    else setProblem(result.message);
    setBusy(false);
  }
  return <DialogContent size={480} title="Turn off and remove the assistant" data-testid="assistant-remove"
    footer={<><Button data-dialog-cancel data-autofocus onClick={onClose}>Cancel</Button><Button variant="danger" loading={busy} disabled={busy} onClick={() => void remove()}>Turn off and remove</Button></>}>
    <p>The Assistant folder goes with everything in it, {note ? `the note "${plainText(note.title)}"` : 'your preferences note'} among them. The note&apos;s text and history are deleted with it and cannot be brought back.</p>
    <p>The conversations with the assistant stay in the Claude folder of the profile.</p>
    {problem && <Notice tone="danger">{problem}</Notice>}
  </DialogContent>;
}
