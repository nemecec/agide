import { Tooltip } from '../../ui/Tooltip';
import { agentText } from './coordModel';

/**
 * Text an agent wrote, as plain text with hidden characters escaped. Text longer than `limit` is cut, and the whole text is the
 * tooltip of the cut text, which then takes focus so a keyboard user can read it too.
 */
export function AgentText({ text, limit, className, 'data-testid': testId }: { readonly text: string | undefined; readonly limit: number; readonly className?: string; readonly 'data-testid'?: string }) {
  const { shown, full, cut } = agentText(text, limit);
  if (!cut) {
    return (
      <span className={className} data-testid={testId}>
        {shown}
      </span>
    );
  }
  return (
    <Tooltip content={<span className="coord-tooltip-text">{full}</span>}>
      <span className={className} tabIndex={0} aria-label={full} data-cut="" data-testid={testId}>
        {shown}
      </span>
    </Tooltip>
  );
}
