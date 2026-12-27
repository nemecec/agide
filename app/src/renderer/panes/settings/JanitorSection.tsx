import { alwaysRulePreview } from '../../../core/janitor/preview';
import { CardFacts } from '../inbox/CardFacts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JanitorRule } from '../../../core/janitor/types';
import type { CleanupMatch, JanitorCheck, RulePayload } from '../../../core/proposals/types';
import type { TreeNode } from '../../../core/tree/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { Switch } from '../../ui/Switch';
import { CHECK_TEXT } from '../inbox/proposalCard';
import { plainText } from '../review/plainText';
import { useTreeChoices } from './resources/useTreeChoices';
const subjects: Record<RulePayload['subject'], string> = {
  'ended-session': 'Ended sessions',
  'finished-task': 'Finished tasks',
  'merged-worktree': 'Merged working folders',
  'empty-task-folder': 'Empty task folders',
  'agent-tab': 'Tabs opened by agents'
};
type Preview = {
  readonly matches: readonly CleanupMatch[];
  readonly kept: readonly {
    nodeId: string;
    check: JanitorCheck;
  }[];
};
type RuleForm = RulePayload & { readonly approval: 'ask' | 'always' };
const initial: RuleForm = {
  subject: 'ended-session',
  folderId: null,
  approval: 'ask',
  afterDays: 7
};
export function JanitorSection() {
  const {
    folders
  } = useTreeChoices();
  const [data, setData] = useState<{
    rules: readonly JanitorRule[];
    kept: readonly string[];
  }>({
    rules: [],
    kept: []
  });
  const [nodes, setNodes] = useState<readonly TreeNode[]>([]);
  const [form, setForm] = useState<RuleForm>(initial);
  const [editing, setEditing] = useState<string>();
  const [preview, setPreview] = useState<Preview>();
  const [problem, setProblem] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const live = useRef(true);
  const loadTicket = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++loadTicket.current;
    try {
      const [rules, tree] = await Promise.all([api().invoke<typeof data>('janitor_rules'), api().invoke<{
        nodes: TreeNode[];
      }>('ui_list_tree')]);
      if (!live.current || ticket !== loadTicket.current) return;
      if (!rules.ok) setProblem(rules.error.message);else if (rules.value?.rules && rules.value?.kept) setData(rules.value);
      if (tree.ok && tree.value?.nodes) setNodes(tree.value.nodes);
    } catch {
      if (live.current) setProblem('The cleanup settings could not be read.');
    }
  }, []);
  useEffect(() => {
    live.current = true;
    void load();
    const off = api().subscribe(event => {
      if (event.type.startsWith('tree.')) void load();
      if (event.type === 'proposal.changed' && (event.kind === 'rule' || event.kind === 'cleanup')) void load();
    });
    return () => {
      live.current = false;
      revision.current++;
      off();
    };
  }, [load]);
  const change = (next: RuleForm) => {
    revision.current++;
    setForm(next);
    setPreview(undefined);
  };
  const changeScope = (next: RulePayload) => change({ ...next, approval: 'ask' });
  const disclosure = alwaysRulePreview(form, { get: id => nodes.find(node => node.id === id) });
  const title = (id: string) => plainText(nodes.find(node => node.id === id)?.title ?? 'a removed node');
  const folder = (id: string | null) => id === null ? 'the whole profile' : plainText(folders.find(node => node.id === id)?.title ?? 'a removed folder');
  const valid = Number.isInteger(form.afterDays) && form.afterDays >= 1 && form.afterDays <= 365;
  const run = async (command: string, input: unknown): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    try {
      const result = await api().invoke<{
        proposalIds?: string[];
      }>(command, input);
      if (!result.ok) {
        setProblem(result.error.message);
        return false;
      }
      if (command === 'janitor_sweep') setMessage('The check finished. Cleanup results and requests are in the inbox.');
      await load();
      return true;
    } catch {
      setProblem('The cleanup command could not finish.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const show = async () => {
    const ticket = ++revision.current;
    setPreview(undefined);
    setProblem(undefined);
    try {
      const result = await api().invoke<Preview>('janitor_preview', { subject: form.subject, folderId: form.folderId, afterDays: form.afterDays });
      if (!live.current || ticket !== revision.current) return;
      if (!result.ok) setProblem(result.error.message);else if (result.value?.matches && result.value?.kept) setPreview(result.value);
    } catch {
      if (live.current && ticket === revision.current) setProblem('The matches could not be read.');
    }
  };
  const save = async () => {
    if (!preview || !valid || busy || (form.approval === 'always' && disclosure === undefined)) return;
    const saved = editing === undefined ? await run('janitor_rule_define', form) : await run('janitor_rule_update', {
      ruleId: editing,
      folderId: form.folderId,
      afterDays: form.afterDays,
      approval: form.approval
    });
    if (saved) {
      setEditing(undefined);
      change(initial);
    }
  };
  return <section className="settings-section settings-janitor" data-testid="settings-janitor">
    <h3>Cleanup</h3>
    <p>A rule starts by asking with a card. You can choose automatic cleanup for a rule. The inbox lists its results and anything that needs your approval.</p>
    {data.rules.length === 0 ? <p>No rules. The app looks for nothing.</p> : <ul>{data.rules.map(rule => <li key={rule.id}>
      <span>{subjects[rule.subject]} · {folder(rule.folderId)} · {rule.afterDays} days · {rule.approval === 'always' ? 'Clean up automatically' : 'Ask with a card'}</span>
      {rule.approval === 'always' && <Button disabled={busy} onClick={() => void run('janitor_rule_update', { ruleId: rule.id, approval: 'ask' })}>Ask each time</Button>}
      <Switch label={`Enable ${subjects[rule.subject]}`} checked={rule.enabled} disabled={busy} onCheckedChange={enabled => void run('janitor_rule_set_enabled', {
          ruleId: rule.id,
          enabled
        })} />
      <Button disabled={busy} onClick={() => {
          setEditing(rule.id);
          change({
            subject: rule.subject,
            folderId: rule.folderId,
            afterDays: rule.afterDays,
            approval: rule.approval
          });
        }}>Edit</Button>
      <Button disabled={busy} onClick={() => void run('janitor_rule_delete', {
          ruleId: rule.id
        })}>Delete</Button>
    </li>)}</ul>}
    <fieldset disabled={busy}>
      <legend>{editing === undefined ? 'New rule' : 'Edit rule'}</legend>
      <label>What<select aria-label="What" value={form.subject} disabled={editing !== undefined} onChange={event => changeScope({
          ...form,
          subject: event.target.value as RulePayload['subject']
        })}>{Object.entries(subjects).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Folder<select aria-label="Folder" value={form.folderId ?? ''} onChange={event => changeScope({
          ...form,
          folderId: event.target.value || null
        })}><option value="">the whole profile</option>{folders.map(entry => <option key={entry.id} value={entry.id}>{plainText(entry.title)}</option>)}</select></label>
      <label>After days<input aria-label="After days" type="number" min={1} max={365} value={form.afterDays} onChange={event => changeScope({
          ...form,
          afterDays: Number(event.target.value)
        })} /></label>
      <label>Approval<select aria-label="Approval" value={form.approval} onChange={event => change({ ...form, approval: event.target.value as RuleForm['approval'] })}>
        <option value="ask">Ask with a card</option><option value="always" disabled={disclosure === undefined}>Clean up automatically</option>
      </select></label>
      {disclosure !== undefined && <div><p>{disclosure.line}</p><CardFacts line={disclosure} /></div>}
      <Button disabled={!valid} onClick={() => void show()}>Show matches</Button>
      <Button disabled={preview === undefined || !valid || busy || (form.approval === 'always' && disclosure === undefined)} onClick={() => void save()}>Save</Button>
      {editing !== undefined && <Button onClick={() => {
        setEditing(undefined);
        change(initial);
      }}>Cancel edit</Button>}
    </fieldset>
    {preview && <div data-testid="janitor-preview"><ul>{preview.matches.map(match => <li key={match.nodeId}>{title(match.nodeId)}</li>)}{preview.kept.map(kept => <li key={kept.nodeId}>{title(kept.nodeId)} — Kept: {CHECK_TEXT[kept.check]}</li>)}</ul>{preview.matches.length === 0 && <p>No matches</p>}</div>}
    <Button disabled={busy} onClick={() => void run('janitor_sweep', {})}>Look now</Button>
    <p>Look now applies enabled automatic rules.</p>
    {message && <p role="status">{message}</p>}
    <h4>Keep</h4><ul>{data.kept.map(id => <li key={id}>{title(id)} <Button disabled={busy} onClick={() => void run('janitor_unkeep', {
          nodeIds: [id]
        })}>Take off the list</Button></li>)}</ul>
    {problem && <Notice tone="danger">{plainText(problem)}</Notice>}
  </section>;
}
