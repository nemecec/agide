import { createContext } from 'react';

/** Stores what a composer holds and is not stored; resolves with the reason of a refusal, or undefined once everything typed is stored. */
export type StoreTyped = () => Promise<string | undefined>;

interface OpenComposer {
  readonly changesetId: string;
  readonly store: StoreTyped;
}

const composers = new Set<OpenComposer>();

/** The changeset whose comments the composers below write; the changeset view provides it. */
export const ComposedChangeset = createContext<string | undefined>(undefined);

/** Lists a composer for as long as it is on the page; returns the function that takes it off the list. */
export const addOpenComposer = (changesetId: string, store: StoreTyped): (() => void) => {
  const composer: OpenComposer = { changesetId, store };
  composers.add(composer);
  return () => void composers.delete(composer);
};

/** Stores the text of every open composer of the changeset, in all panes of the window; resolves with the first refusal. */
export const storeOpenComposers = async (changesetId: string): Promise<string | undefined> => {
  const answers = await Promise.all([...composers].filter((composer) => composer.changesetId === changesetId).map((composer) => composer.store()));
  return answers.find((answer) => answer !== undefined);
};
