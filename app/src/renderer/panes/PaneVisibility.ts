import { createContext, useContext } from 'react';

export const PaneVisibility = createContext(true);
export const usePaneVisible = (): boolean => useContext(PaneVisibility);
