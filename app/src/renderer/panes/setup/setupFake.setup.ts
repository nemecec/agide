import { createElement } from 'react';
import type { SetupStatus, StepId, StepStatus } from '../../../core/setup/types';
import { STEP_IDS } from '../../../core/setup/types';
import { specOf } from '../../../core/setup/steps';
import type { LeafNode } from '../../../core/tree/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { SetupStepView } from './SetupStepView';
import { resetSetupStore } from './setupStore';

/** Test support: a setup status, a step leaf and a mounted step view over the fake API. */
export type StepOverride = { [K in keyof StepStatus]?: StepStatus[K] | undefined };

export const step = (id: StepId, over: StepOverride = {}): StepStatus => {
  const leafId = 'leafId' in over ? over.leafId : `leaf-${id}`;
  const itemId = 'itemId' in over ? over.itemId : `item-${id}`;
  return {
    id,
    title: over.title ?? specOf(id).title,
    required: over.required ?? specOf(id).required,
    state: over.state ?? 'open',
    ...(over.detail === undefined ? {} : { detail: over.detail }),
    ...(leafId === undefined ? {} : { leafId }),
    ...(itemId === undefined ? {} : { itemId }),
  };
};

export const setupStatus = (overrides: Partial<Record<StepId, StepOverride>> = {}, over: Partial<SetupStatus> = {}): SetupStatus => ({
  needed: true,
  folderId: 'folder-setup',
  steps: STEP_IDS.map((id) => step(id, overrides[id] ?? {})),
  allSet: false,
  ...over,
});

export const leafOf = (id: StepId): LeafNode => ({ kind: 'leaf', id: `leaf-${id}`, parentId: 'folder-setup', title: specOf(id).title, order: 0, surfaceType: 'profile-setup', surfaceId: id }) as LeafNode;

export interface Mounted {
  readonly fake: FakeApi;
  readonly rendered: Rendered;
}

export async function mountStep(id: StepId, status: SetupStatus, responders: Record<string, unknown> = {}): Promise<Mounted> {
  resetSetupStore();
  const fake = installFakeApi({ setup_status: status, ui_list_tree: { nodes: [] }, session_list: [], ...responders });
  const rendered = await render(createElement(SetupStepView, { node: leafOf(id) }));
  return { fake, rendered };
}

export const calls = (fake: FakeApi, command: string): unknown[] => fake.invoke.mock.calls.filter(([called]) => called === command).map(([, input]) => input);

export const byTestId = <T extends HTMLElement>(id: string): T | null => document.querySelector<T>(`[data-testid="${id}"]`);

export const buttonByText = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};
