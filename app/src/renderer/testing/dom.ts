import { act } from 'react';

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** Sets the value of a form field the way a user's input does, so React's change handler runs. */
export async function setValue(field: Field, value: string): Promise<void> {
  const prototype = Object.getPrototypeOf(field) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  await act(async () => {
    setter?.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

export const click = (element: Element): Promise<void> => act(async () => (element as HTMLElement).click());

/** Opens a Select from its trigger with the keyboard and picks the option with the given label. */
export async function chooseOption(trigger: Element, label: string): Promise<void> {
  await act(async () => {
    (trigger as HTMLElement).focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((candidate) => candidate.textContent === label);
  if (!option) throw new Error(`no option "${label}" in the open list`);
  await click(option);
}

const pause = (ms: number): Promise<void> => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const waitUntil = async (done: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100 && !done(); attempt += 1) await pause(10);
};

/**
 * Opens a menu from its trigger with the keyboard and returns its entries. An earlier menu gives the focus back in a timer
 * after it has left the page, which would close a menu that opens before it, so the pause after the wait lets that timer run.
 */
export async function openMenu(trigger: Element): Promise<HTMLElement[]> {
  const entries = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  await waitUntil(() => document.querySelector('[role="menu"]') === null);
  await pause(0);
  await act(async () => {
    (trigger as HTMLElement).focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  await waitUntil(() => entries().length > 0);
  return entries();
}
