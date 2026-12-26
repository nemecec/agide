import { useEffect, useState } from 'react';
import type { TreeNode } from '../../../core/tree/types';
import { callCommand, unwrapList } from '../../panes/notes/commandCall';
import { DialogContent } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Notice } from '../../ui/Notice';
import { Hint } from '../../ui/Hint';
import { titleRows, type TitleRow } from './titlesModel';
import './assistant.css';

export function TitlesDialog({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<readonly TitleRow[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<'warning' | 'success'>();
  async function load(kept: ReadonlySet<string> = new Set()) {
    const result = await callCommand('ui_list_tree');
    if (!result.ok) { setProblem(result.message); return false; }
    setRows(titleRows(unwrapList<TreeNode>(result.value, 'nodes'), kept));
    setLoaded(true);
    return true;
  }
  useEffect(() => { void load(); }, []);
  async function confirm() {
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    const picked = rows.filter(row => selected.has(row.nodeId));
    const changed = new Set<string>();
    let refusal: string | undefined;
    for (let offset = 0; offset < picked.length; offset += 200) {
      const batch = picked.slice(offset, offset + 200);
      const result = await callCommand<{ confirmed: number; skipped: readonly string[] }>('ui_confirm_titles', { titles: batch.map(({ nodeId, title }) => ({ nodeId, title })) });
      if (!result.ok) { refusal = result.message; break; }
      for (const id of result.value?.skipped ?? []) changed.add(id);
    }
    const kept = new Set([...skipped, ...changed]);
    setSkipped(kept);
    const refreshed = await load(kept);
    setSelected(new Set());
    if (refusal !== undefined) setProblem(refusal);
    else if (refreshed) setNotice(changed.size ? 'warning' : 'success');
    setBusy(false);
  }
  return <DialogContent size={640} title="Titles the assistant may read" data-testid="assistant-titles"
    description="The app does not know who wrote these titles. Tick the ones that are yours; the assistant then reads them. Read each title first: an agent can have written a title in a folder where one runs. A folder that holds a session or a browser tab is not in the list; rename it to let the assistant read its title. The same title counts when the rename box shows all of it."
    footer={<><Button data-dialog-cancel data-autofocus onClick={onClose}>Close</Button><Button variant="primary" disabled={!selected.size || busy} loading={busy} onClick={() => void confirm()}>Let the assistant read them</Button></>}>
    <Hint>A task folder whose session leaf is gone looks like a folder you made and can appear here.</Hint>
    {loaded && rows.length === 0 && <p>There is no title to confirm.</p>}
    <div className="assistant-title-list">{rows.map(row => <div key={row.nodeId} data-skipped={row.changed !== undefined || undefined}>
      <Checkbox checked={selected.has(row.nodeId)} disabled={busy} label={row.shown} description={`in ${row.parent}${row.changed === undefined ? '' : `; ${row.changed}`}${row.reachable ? '; an agent can rename it' : ''}`}
        onCheckedChange={checked => setSelected(previous => { const next = new Set(previous); if (checked) next.add(row.nodeId); else next.delete(row.nodeId); return next; })} />
    </div>)}</div>
    {problem && <Notice tone="danger">{problem}</Notice>}
    {notice && <Notice tone={notice}>{notice === 'warning' ? 'Some titles changed while this list was open. Each one that needs your tick again shows with its present text; tick it when it is yours.' : 'The assistant can read the titles you ticked.'}</Notice>}
  </DialogContent>;
}
