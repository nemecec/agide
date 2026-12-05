import { ToolbarItem } from '../../ui/Toolbar';
import type { BrowserTabView } from './model';
import { ExtensionActionButton } from './extensions/ExtensionActionButton';
import { useExtensionActions } from './extensions/useExtensionActions';

export interface ExtensionActionsProps {
  readonly leafId: string;
  /** The state of the tab; its service decides which extensions have a button. */
  readonly view: BrowserTabView & { readonly known: true };
}

/** The toolbar buttons of the extensions loaded for the tab's service, in the order of the extension host. */
export function ExtensionActions({ leafId, view }: ExtensionActionsProps) {
  const { buttons, expandedId, activate, register } = useExtensionActions(leafId, view);
  if (buttons.length === 0) return null;
  return (
    <div className="extension-actions" data-testid="extension-actions">
      {buttons.map((model) => (
        <ToolbarItem key={model.extensionId} asChild>
          <ExtensionActionButton model={model} expanded={expandedId === model.extensionId} onActivate={activate} ref={(element) => register(model.extensionId, element)} />
        </ToolbarItem>
      ))}
    </div>
  );
}
