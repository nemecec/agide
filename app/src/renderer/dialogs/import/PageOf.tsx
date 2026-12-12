import { useState, type ReactNode } from 'react';
import { PAGE } from '../../../core/import/types';
import { Button } from '../../ui/Button';

export function PageOf<T>({ items, label, children }: {
  items: readonly T[]; label: string; children: (item: T, index: number) => ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const last = Math.max(0, Math.ceil(items.length / PAGE) - 1);
  const page = Math.min(offset, last);
  const start = page * PAGE;
  return <>{items.slice(start, start + PAGE).map((item, index) => children(item, start + index))}
    {last > 0 && <div className="import-actions">
      <Button size="sm" disabled={page === 0} onClick={() => setOffset(page - 1)}>Previous {label}</Button>
      <Button size="sm" disabled={page === last} onClick={() => setOffset(page + 1)}>Next {label}</Button>
    </div>}
  </>;
}
