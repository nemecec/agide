// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../testing/render';
import { Dialog } from './Dialog';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

/** A list whose rows open a Dialog; confirming it removes the row when `removes` is set, as a release removes a holder row. */
function Harness({ removes, withFallback }: { readonly removes: boolean; readonly withFallback: boolean }) {
  const [rows, setRows] = useState(['a', 'b']);
  const [open, setOpen] = useState<string | undefined>(undefined);
  return createElement(
    'div',
    null,
    createElement('h4', { tabIndex: -1, 'data-testid': 'heading' }, 'Rows'),
    ...rows.map((row) => createElement('button', { key: row, type: 'button', 'data-testid': `open-${row}`, onClick: () => setOpen(row) }, row)),
    open === undefined
      ? null
      : createElement(Dialog, {
          open: true,
          onOpenChange: (next: boolean) => {
            if (!next) setOpen(undefined);
          },
          title: 'Confirm',
          ...(withFallback ? { fallbackFocus: () => document.querySelector<HTMLElement>('[data-testid="heading"]') } : {}),
          children: createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'confirm',
              onClick: () => {
                if (removes) setRows((current) => current.filter((row) => row !== open));
                setOpen(undefined);
              },
            },
            'Confirm',
          ),
        }),
  );
}

const byId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openAndConfirm(): Promise<void> {
  const opener = byId('open-a')!;
  opener.focus();
  await act(async () => opener.click());
  await vi.waitFor(() => expect(byId('confirm'), 'the Dialog is open').not.toBeNull());
  await act(async () => byId('confirm')!.click());
}

describe('Dialog focus on close', () => {
  it('returns focus to the element that opened it while that element is still there', async () => {
    rendered = await render(createElement(Harness, { removes: false, withFallback: true }));
    await openAndConfirm();
    await vi.waitFor(() => expect(document.activeElement, 'the opener has focus again').toBe(byId('open-a')));
  });

  it('moves focus to the fallback when the element that opened it is gone', async () => {
    rendered = await render(createElement(Harness, { removes: true, withFallback: true }));
    await openAndConfirm();
    await vi.waitFor(() => expect(document.activeElement, 'the fallback has focus').toBe(byId('heading')));
  });

  it('leaves focus alone without a fallback when the element that opened it is gone', async () => {
    rendered = await render(createElement(Harness, { removes: true, withFallback: false }));
    await openAndConfirm();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(document.activeElement, 'nothing in the list has focus').not.toBe(byId('heading'));
  });
});

describe('Dialog semantics', () => {
  it('is a modal dialog for assistive technology: Radix sets the role and this component adds aria-modal', async () => {
    rendered = await render(createElement(Dialog, { open: true, onOpenChange: () => undefined, title: 'Confirm', children: 'Sure?' }));
    const dialog = document.querySelector('.ui-dialog');
    expect(dialog?.getAttribute('role'), 'role').toBe('dialog');
    expect(dialog?.getAttribute('aria-modal'), 'the dialog says it is modal').toBe('true');
  });
});
