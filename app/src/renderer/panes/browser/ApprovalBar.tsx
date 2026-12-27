import { useState } from 'react';
import { api } from '../../api';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { SURFACE_ICONS } from '../../ui/icons';
import { Menu } from '../../ui/Menu';
import type { MenuEntry } from '../../ui/menuModel';
import { plainText } from '../review/plainText';
import { ApprovalDetails } from './ApprovalDetails';
import { useApprovalActivation } from './useApprovalActivation';
import type { BrowserApproval } from './model';

type Props = { readonly approval: BrowserApproval; readonly onAnswered: () => void };

export function ApprovalBar(props: Props) {
  return <ApprovalBody key={props.approval.id} {...props} />;
}

function ApprovalBody({ approval, onAnswered }: Props) {
  const activation = useApprovalActivation();
  const [error, setError] = useState<string>();
  const answer = (value: 'deny' | 'once' | 'session' | 'always'): void => {
    void activation.run(async () => {
      setError(undefined);
      try {
        const result = await api().invoke('browser_answer_approval', { id: approval.id, answer: value });
        if (!activation.isCurrent()) return result.ok;
        if (!result.ok) { setError(result.error.message); return false; }
        onAnswered();
        return true;
      } catch { if (activation.isCurrent()) setError('The answer could not be sent. Try again.'); return false; }
    });
  };
  const more: MenuEntry[] = [
    { label: 'Allow for this session', disabled: activation.disabled, run: () => answer('session') },
    ...(approval.service === 'web' ? [{ label: 'Always allow this site', disabled: activation.disabled, run: () => answer('always') }] : []),
  ];
  return <Banner
    {...activation.events}
    className="approval-bar"
    tone="warning"
    icon={SURFACE_ICONS.agent.icon}
    aria-label="Agent permission request"
    data-testid="approval-bar"
    message={<>
      <p>{approval.sessionTitle ? <>The session <strong>{plainText(approval.sessionTitle)}</strong></> : 'An agent'} asks to {approval.kind === 'navigate' ? 'open' : 'act on'} this tab.</p>
      <ApprovalDetails value={approval} />
      {error !== undefined && <p role="alert">{plainText(error)}</p>}
    </>}
    actions={<>
      <Button size="sm" disabled={activation.disabled} onClick={() => answer('deny')}>Deny</Button>
      <Button size="sm" variant="primary" disabled={activation.disabled} onClick={() => answer('once')}>Allow once</Button>
      {approval.grantable && <Menu align="end" entries={more} trigger={<Button size="sm" disabled={activation.disabled} chevron aria-label="More answers">More</Button>} />}
    </>}
  />;
}
