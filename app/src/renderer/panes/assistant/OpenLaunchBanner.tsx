import { useEffect, useState } from 'react';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { callCommand } from '../notes/commandCall';
import { plainText } from '../review/plainText';
import { useOpenLaunches } from './openLaunches';

export function OpenLaunchBanner({ sessionId }: { readonly sessionId: string }) {
  const items = useOpenLaunches(sessionId);
  const [problem, setProblem] = useState<string>();
  useEffect(() => setProblem(undefined), [items]);
  const item = items[0];
  if (item === undefined) return null;
  const open = async () => {
    const result = await callCommand('inbox_open_item', { itemId: item.id });
    if (!result.ok) setProblem(result.message);
  };
  return <><Banner tone="warning" data-testid="assistant-open-launch"
    message={`The assistant asks to start work and waits for your answer${items.length > 1 ? ` on ${items.length} cards` : ''}`}
    actions={<Button size="sm" onClick={() => void open()}>Open the card</Button>} />
    {problem !== undefined && <Notice tone="warning">{plainText(problem)}</Notice>}
  </>;
}
