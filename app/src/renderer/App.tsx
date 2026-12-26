import { useEffect } from 'react';
import { DialogHost } from './dialogs/DialogHost';
import { watchKeyboard } from './panes/openNode';
import { SwarmActionDialogs } from './panes/swarm/SwarmActionDialogs';
import { LayoutHost } from './layout/LayoutHost';
import { QuickBarHost } from './quickbar/QuickBarHost';
import { ThemeNotice } from './theme/ThemeNotice';
import { TooltipProvider } from './ui/index';

/** The window is a layout host: the layout file says which panes it shows and where. Dialogs float above it. */
export function App() {
  useEffect(watchKeyboard, []);
  return (
    <TooltipProvider>
      <LayoutHost />
      <DialogHost />
      <QuickBarHost />
      <SwarmActionDialogs />
      <ThemeNotice />
    </TooltipProvider>
  );
}
