import './approvalDetails.css';
import { plainText } from '../review/plainText';

export interface ApprovalDetailsValue {
  readonly appNote?: string | undefined;
  readonly origin: string;
  readonly object?: string | undefined;
  readonly tool: string;
  readonly summary: string;
}

export function ApprovalDetails({ value }: { readonly value: ApprovalDetailsValue }) {
  return <div className="approval-details">
    {value.appNote !== undefined && <p><strong data-testid="approval-app-note">{plainText(value.appNote)}</strong></p>}
    <p>Origin: <code>{plainText(value.origin)}</code></p>
    {value.object !== undefined && <p>Object: <code>{plainText(value.object)}</code></p>}
    <p>Tool: <code>{plainText(value.tool)}</code></p>
    <div className="approval-agent-text">
      <p>Text written by the agent</p>
      <pre data-testid="approval-agent-summary">{plainText(value.summary, { multiline: true })}</pre>
    </div>
  </div>;
}
