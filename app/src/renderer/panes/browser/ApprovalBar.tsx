import { api } from '../../api';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { SURFACE_ICONS } from '../../ui/icons';
import { Menu } from '../../ui/Menu';
import type { MenuEntry } from '../../ui/menuModel';
import type { BrowserApproval } from './model';

/**
 * The permission request of an agent, drawn in the tab chrome outside the page view so a page cannot imitate it. The
 * app's note, when there is one, comes first and in bold; the agent's summary is quoted, so the agent's words cannot
 * pass for the app's. A request that keeps no grant offers only deny and allow once.
 */
export function ApprovalBar({ approval, onAnswered }: { readonly approval: BrowserApproval; readonly onAnswered: () => void }) {
  const answer = (value: 'deny' | 'once' | 'session' | 'always'): void => {
    void api()
      .invoke('browser_answer_approval', { id: approval.id, answer: value })
      .then(onAnswered);
  };
  const who = approval.sessionTitle ? (
    <>
      The session <strong>{approval.sessionTitle}</strong>
    </>
  ) : (
    'An agent'
  );
  const more: MenuEntry[] = [
    { label: 'Allow for this session', run: () => answer('session') },
    ...(approval.service === 'web' ? [{ label: 'Always allow this site', run: () => answer('always') }] : []),
  ];
  return (
    <Banner
      tone="warning"
      icon={SURFACE_ICONS.agent.icon}
      aria-label="Agent permission request"
      data-testid="approval-bar"
      message={
        <>
          {approval.appNote !== undefined && (
            <>
              <strong data-testid="approval-app-note">{approval.appNote}</strong>{' '}
            </>
          )}
          {who} asks to {approval.kind === 'navigate' ? 'open' : 'act on'}{' '}
          <code>{approval.origin}</code>
          {approval.object !== undefined && <> ({approval.object})</>}
          {approval.kind === 'act' && (
            <>
              : {approval.tool}, <q data-testid="approval-agent-summary">{approval.summary}</q>
            </>
          )}
        </>
      }
      actions={
        <>
          <Button size="sm" onClick={() => answer('deny')}>
            Deny
          </Button>
          <Button size="sm" variant="primary" onClick={() => answer('once')}>
            Allow once
          </Button>
          {approval.grantable && <Menu align="end" entries={more} trigger={<Button size="sm" chevron aria-label="More answers">More</Button>} />}
        </>
      }
    />
  );
}
