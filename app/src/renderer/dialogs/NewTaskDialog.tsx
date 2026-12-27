import type { CommandResult } from '../../core/commands/types';
import { parseTaskSource } from '../../core/tasks/parseSource';
import { previewTaskStart, type PreviewInput } from '../../core/tasks/preview';
import { showSurface } from '../layout/showSurface';
import { treeChoiceLabel } from '../panes/treeChoiceLabel';
import { useEffect, useRef, useState } from 'react';
import type { TaskStartResult } from '../../core/tasks/types';
import type { TreeNode } from '../../core/tree/types';
import type { PermissionOptions } from '../../core/permissions/options';
import { api } from '../api';
import { openSetupStep } from '../panes/setup/openSetupStep';
import { buildStartInput, detectKind, KIND_LABEL, type ModeChoice, type TaskForm } from './task/taskForm';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { DialogContent } from '../ui/Dialog';
import { Disclosure } from '../ui/Disclosure';
import { Field, TextArea, TextField } from '../ui/Field';
import { Hint } from '../ui/Hint';
import { Notice } from '../ui/Notice';
import { Select } from '../ui/Select';
import './task/task.css';

interface Preview {
  readonly previewInput?: PreviewInput;
  readonly commands: readonly string[];
  readonly prompt: string;
  readonly fork?: string;
  readonly refusal?: string;
  readonly repoPath?: string;
}

const MODES: { readonly value: ModeChoice; readonly label: string }[] = [
  { value: 'profile', label: 'Profile default' },
  { value: 'auto', label: 'Auto' },
  { value: 'default', label: 'Ask every time' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan' },
];

/**
 * The new-task dialog of 0028 section 13: source with a detected-kind chip, instruction, repository, base,
 * parent folder, permission mode and a preview. The isolation provider is the profile's. A `source` fills the
 * field when the dialog opens; the dialog starts nothing until Start is pressed.
 */
export function NewTaskDialog({ parentFolderId, source, onClose }: { readonly parentFolderId: string | null; readonly source?: string; readonly onClose: () => void }) {
  const [form, setForm] = useState<TaskForm>({ source: source ?? '', instruction: '', repoPath: '', base: '', parentFolderId: parentFolderId ?? '', mode: 'profile' });
  const [folders, setFolders] = useState<readonly TreeNode[]>([]);
  const [repositories, setRepositories] = useState<readonly string[]>([]);
  const [readPreview, setPreview] = useState<Preview | undefined>();
  const [previewError, setPreviewError] = useState<string | undefined>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [signIn, setSignIn] = useState(false);
  const [signInProblem, setSignInProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [profileMode, setProfileMode] = useState<string | undefined>();
  const kind = detectKind(form.source);
  const set = <K extends keyof TaskForm>(key: K, value: TaskForm[K]): void => setForm((current) => ({ ...current, [key]: value }));

  useEffect(() => {
    void api().invoke<{ nodes: TreeNode[] }>('ui_list_tree').then((result) => result.ok && setFolders(result.value.nodes.filter((node) => node.kind === 'folder')));
    void api()
      .invoke<PermissionOptions>('permissions_options', {})
      .then((result) => {
        const label = result.ok ? result.value?.modes.find((mode) => mode.id === result.value.settings.defaultMode)?.label : undefined;
        if (label !== undefined) setProfileMode(label);
      });
    void api().invoke<{ repositories: string[] }>('task_repositories').then((result) => result.ok && setRepositories(result.value.repositories));
  }, []);

  const parsed = parseTaskSource(form.source);
  const prKey = parsed.kind === 'pull-request' ? `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}#${parsed.number}` : undefined;
  const [readKey, setReadKey] = useState<string>();
  const [retry, setRetry] = useState(0);
  const reads = useRef(new Map<string, Promise<CommandResult<Preview>>>());
  const previewSource = prKey ?? form.source;
  const previewInstruction = prKey === undefined ? form.instruction : '';
  const previewRepo = prKey === undefined ? form.repoPath : '';
  const previewBase = prKey === undefined ? form.base : '';
  const shouldRead = prKey !== undefined || previewOpen;
  useEffect(() => {
    setPreview(undefined);
    setPreviewError(undefined);
    setSignIn(false);
    if (!shouldRead || kind === undefined) return;
    let current = true;
    const read = (): void => {
      const input = { source: previewSource, ...(previewInstruction.trim() ? { instruction: previewInstruction.trim() } : {}), ...(previewRepo.trim() ? { repoPath: previewRepo.trim() } : {}), ...(previewBase.trim() ? { base: previewBase.trim() } : {}) };
      const pending = (prKey === undefined ? undefined : reads.current.get(prKey)) ?? api().invoke<Preview>('task_preview', input).catch((failure: unknown): CommandResult<Preview> => ({ ok: false, error: { code: 'failed', message: failure instanceof Error ? failure.message : String(failure) } }));
      if (prKey !== undefined) reads.current.set(prKey, pending);
      void pending.then((result) => {
        if (!current) return;
        setReadKey(prKey);
        setPreview(result.ok ? result.value : undefined);
        setPreviewError(result.ok ? undefined : result.error.message);
        setSignIn(!result.ok && (result.error.details as { code?: string } | undefined)?.code === 'gh_not_signed_in');
      });
    };
    const timer = prKey === undefined ? undefined : setTimeout(read, 300);
    if (prKey === undefined) read();
    return () => { current = false; clearTimeout(timer); };
  }, [shouldRead, previewSource, previewInstruction, previewRepo, previewBase, kind, prKey, retry]);
  const readyPreview = prKey === undefined || readKey === prKey ? readPreview : undefined;
  const preview = prKey !== undefined && readyPreview !== undefined ? {
    ...previewTaskStart({ ...readyPreview.previewInput, source: form.source, ...(form.repoPath.trim() && form.repoPath.trim() !== readyPreview.repoPath ? { remote: '<repository remote>' } : {}), worktreeDir: readyPreview.previewInput?.worktreeDir ?? '<worktree directory>', ...(form.instruction.trim() ? { instruction: form.instruction.trim() } : {}), ...((form.repoPath.trim() || readyPreview.repoPath) ? { repoPath: form.repoPath.trim() || readyPreview.repoPath! } : {}) }),
    ...(readyPreview.fork === undefined ? {} : { fork: readyPreview.fork }),
  } : readyPreview;

  const start = async (): Promise<void> => {
    if (pending.current) return;
    if (kind === 'pull-request' && (preview === undefined || preview.refusal !== undefined)) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    setSignIn(false);
    setSignInProblem(undefined);
    const result = await api().invoke<TaskStartResult>('task_start', buildStartInput(form)).catch((failure: unknown) => ({ ok: false as const, error: { message: failure instanceof Error ? failure.message : String(failure), details: undefined } }));
    pending.current = false;
    setBusy(false);
    if (result.ok) { showSurface(); onClose(); }
    else {
      setError(result.error.message);
      setSignIn((result.error.details as { code?: unknown } | undefined)?.code === 'gh_not_signed_in');
    }
  };

  // The setup leaf of the GitHub step is where the profile signs in; the dialog closes so the leaf shows.
  const setUpGithub = async (): Promise<void> => {
    const problem = await openSetupStep('github');
    if (problem === undefined) onClose();
    else setSignInProblem(problem);
  };

  const repoFromPreview = preview?.repoPath;
  return (
    <DialogContent
      title="New task"
      className="task-dialog"
      data-testid="new-task-dialog"
      data-parent={parentFolderId ?? ''}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && kind !== undefined) void start();
      }}
      footer={
        <>
          <Button disabled={busy} data-dialog-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" data-testid="task-start" disabled={busy || kind === undefined || (kind === 'pull-request' && (preview === undefined || preview.refusal !== undefined))} loading={busy}>
            {busy ? 'Starting…' : 'Start'}
          </Button>
        </>
      }
    >
      <TextArea
        label="Source"
        data-autofocus
        data-testid="task-source"
        rows={3}
        value={form.source}
        placeholder="A prompt, a GitHub pull request URL, or a Jira key"
        onChange={(event) => set('source', event.target.value)}
      />
      <div>
        <Chip data-testid="task-kind" label={kind === undefined ? 'Nothing entered' : KIND_LABEL[kind]} />
      </div>
      {kind !== undefined && kind !== 'prompt' && <TextArea label="Instruction (optional)" data-testid="task-instruction" rows={2} value={form.instruction} onChange={(event) => set('instruction', event.target.value)} />}
      <TextField
        label="Repository"
        data-testid="task-repo"
        title={form.repoPath || repoFromPreview}
        list="task-repositories"
        mono
        value={form.repoPath}
        placeholder={repoFromPreview ?? (kind === 'pull-request' ? (preview?.refusal !== undefined ? 'Choose a repository path' : 'Found when the task starts') : 'No repository')}
        onChange={(event) => set('repoPath', event.target.value)}
      />
      <datalist id="task-repositories">
        {repositories.map((path) => (
          <option key={path} value={path} />
        ))}
      </datalist>
      {(kind === 'prompt' || kind === 'jira') && form.repoPath.trim() !== '' && <TextField label="Base" data-testid="task-base" mono value={form.base} placeholder="origin/HEAD" onChange={(event) => set('base', event.target.value)} />}
      <Field label="Parent folder">
        {(control) => (
          <Select {...control} data-testid="task-parent" value={form.parentFolderId} onValueChange={(value) => set('parentFolderId', value)} options={[{ value: '', label: 'Top level' }, ...folders.map((folder) => ({ value: folder.id, label: treeChoiceLabel(folder, folders) }))]} />
        )}
      </Field>
      <Field label="Permission mode">
        {(control) => (
          <Select
            {...control}
            data-testid="task-mode"
            value={form.mode}
            onValueChange={(value) => set('mode', value as ModeChoice)}
            options={MODES.map((mode) => ({ value: mode.value, label: mode.value === 'profile' && profileMode !== undefined ? `${mode.label} (${profileMode})` : mode.label }))}
          />
        )}
      </Field>
      <Hint>Isolation: the profile&apos;s provider.</Hint>
      {kind === 'pull-request' && preview?.fork !== undefined && <Notice tone="warning">Code comes from the fork owned by {preview.fork}.</Notice>}
      {(previewError !== undefined || (kind === 'pull-request' && preview === undefined)) && <Notice tone={previewError === undefined ? 'info' : 'danger'}>{previewError ?? 'Reading the pull request before starting…'}</Notice>}
      {preview?.refusal !== undefined && <Notice tone="danger">{preview.refusal}</Notice>}
      {(previewError !== undefined || preview?.refusal !== undefined) && <Button onClick={() => { if (prKey !== undefined) reads.current.delete(prKey); setRetry((value) => value + 1); }}>Try again</Button>}
      <Disclosure label="Preview" open={previewOpen} onOpenChange={setPreviewOpen}>
        {preview && (
          <div data-testid="task-preview">
            <pre>{preview.commands.join('\n') || 'No commands run before the session starts.'}</pre>
            <pre>{preview.prompt}</pre>
          </div>
        )}
      </Disclosure>
      {error && (
        <Notice tone="danger" data-testid="task-error">
          {error}
        </Notice>
      )}
      {signIn && (
        <div>
          <Button data-testid="task-setup-github" onClick={() => void setUpGithub()}>
            Set up GitHub
          </Button>
        </div>
      )}
      {signInProblem !== undefined && (
        <Notice tone="warning" data-testid="task-setup-problem">
          {signInProblem}
        </Notice>
      )}
    </DialogContent>
  );
}
