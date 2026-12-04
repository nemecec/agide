import { useState } from 'react';
import type { ItemContextInfo } from '../../../core/inbox/viewTypes';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/Field';
import { Notice } from '../../ui/Notice';
import { announceProjectSummarySaved } from './useInbox';
import './InboxViews.css';

const SUMMARY_MAX = 2000;

/**
 * Edits the summary of the card's project (0043 section 4.9). An empty text clears it. The summary is the user's own
 * text; a saved one reaches the cards of every pane through the summary signal of `useInbox`.
 */
export function ProjectSummaryEditor({ project }: { readonly project: NonNullable<ItemContextInfo['project']> }) {
  const [text, setText] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    if (text === undefined) return;
    setBusy(true);
    const trimmed = text.trim();
    const result = await api().invoke('inbox_set_project_summary', { folderId: project.id, summary: trimmed === '' ? null : trimmed });
    setBusy(false);
    if (!result.ok) return setProblem(result.error.message);
    setProblem(undefined);
    setText(undefined);
    announceProjectSummarySaved();
  };

  const cancel = (): void => {
    setText(undefined);
    setProblem(undefined);
  };

  if (text === undefined) {
    return (
      <div className="inbox-project-editor">
        <Button variant="quiet" size="sm" onClick={() => setText(project.summary ?? '')} data-testid="inbox-project-summary-edit">
          Edit
        </Button>
      </div>
    );
  }
  return (
    <div className="inbox-project-editor" data-testid="inbox-project-summary-editor">
      <TextArea
        label="Project summary"
        help="Agents and cards show it to tell the project apart. Leave it empty to remove it."
        value={text}
        rows={4}
        maxLength={SUMMARY_MAX}
        onChange={(event) => setText(event.target.value)}
        data-autofocus
        data-testid="inbox-project-summary-input"
      />
      {problem !== undefined && <Notice tone="danger">{problem}</Notice>}
      <div className="inbox-project-editor-actions">
        <Button variant="primary" size="sm" loading={busy} onClick={() => void save()} data-testid="inbox-project-summary-save">
          Save
        </Button>
        <Button variant="quiet" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
