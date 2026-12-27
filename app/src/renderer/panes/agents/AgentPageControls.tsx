import { Button } from '../../ui/Button';
import { plainText } from '../review/plainText';
import type { useAgentPage } from './useAgentPage';

export function AgentPageControls({ value }: { readonly value: ReturnType<typeof useAgentPage> }) {
  return <div className="agent-page-controls">
    {value.failure !== undefined && <p role="alert">{plainText(value.failure)}</p>}
    {value.total !== undefined && value.total > value.agents.length && <span>Page {value.page}; {value.total - value.agents.length} agents outside this page. </span>}
    {value.page > 1 && <Button disabled={value.loading} onClick={value.previous}>Previous agents</Button>}
    {value.next !== undefined && <Button disabled={value.loading} onClick={value.more}>More agents</Button>}
  </div>;
}
