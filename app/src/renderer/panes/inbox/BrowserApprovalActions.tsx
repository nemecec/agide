import { useState } from 'react';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { plainText } from '../review/plainText';
import { useApprovalActivation } from '../browser/useApprovalActivation';

export function BrowserApprovalActions({ id }: { readonly id: string }) {
  const activation = useApprovalActivation();
  const [error, setError] = useState<string>();
  const answer = (value: 'deny' | 'once') => void activation.run(async () => {
    setError(undefined);
    try {
      const result = await api().invoke('browser_answer_approval', { id, answer: value });
      if (!result.ok) setError(result.error.message);
      return result.ok;
    } catch { setError('The answer could not be sent. Try again.'); return false; }
  });
  return <div {...activation.events}>
    {error !== undefined && <p role="alert">{plainText(error)}</p>}
    <Button disabled={activation.disabled} onClick={() => answer('deny')} data-testid="inbox-browser-deny">Deny</Button>
    <Button variant="primary" disabled={activation.disabled} onClick={() => answer('once')} data-testid="inbox-browser-allow-once">Allow once</Button>
  </div>;
}
