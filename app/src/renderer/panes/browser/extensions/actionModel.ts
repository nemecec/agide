import type { ServiceId } from '../../../../core/browser/types';
import { extensionIdSchema } from '../../../../core/browser/extensions/schemas';
import type { BrowserActionState, ExtensionActionState, TabActionValues } from '../extensionActionsApi';
import { cleanText } from './cleanText';

/** The words of an extension are plain text: at most this many characters of a title and of a badge. */
export const TITLE_LIMIT = 80;
export const BADGE_LIMIT = 8;

/** The address that the library's `crx` scheme answers with the action's icon for a tab, 32 pixels, scaled to fit. */
export function iconUrl(extensionId: string, service: ServiceId, contentsId: number, iconModified: number | undefined): string {
  const query = new URLSearchParams({ tabId: String(contentsId), partition: `persist:${service}` });
  if (iconModified !== undefined) query.set('t', String(iconModified));
  return `crx://extension-icon/${extensionId}/32/2?${query.toString()}`;
}

export interface ActionButtonModel {
  readonly extensionId: string;
  /** Plain text, never empty. */
  readonly title: string;
  readonly badge?: string;
  /** The action opens a popup; without one, a click only tells the extension. */
  readonly hasPopup: boolean;
  readonly iconUrl: string;
}

export interface TabContext {
  readonly service: ServiceId;
  readonly contentsId: number;
  /** The extensions that the host loaded in the tab's service, in its order. */
  readonly loaded: readonly { readonly id: string; readonly title: string }[];
}

/** A value of the tab, else the value of the action; the tab's own entry overrides, as in Chrome. */
function valueOf<K extends keyof TabActionValues>(action: ExtensionActionState, own: TabActionValues | undefined, key: K): TabActionValues[K] {
  return own?.[key] !== undefined ? own[key] : (action as TabActionValues)[key];
}

/**
 * The buttons of one tab: an action of the library's state gets a button only when the host reports its extension as
 * loaded in the tab's service and its id has the form of an extension id, since the id is part of the icon address.
 */
export function buttonsOf(state: BrowserActionState | undefined, context: TabContext): ActionButtonModel[] {
  if (state === undefined) return [];
  const buttons: ActionButtonModel[] = [];
  for (const extension of context.loaded) {
    if (!extensionIdSchema.safeParse(extension.id).success) continue;
    const action = state.actions.find((candidate) => candidate.id === extension.id);
    if (action === undefined) continue;
    const own = action.tabs[String(context.contentsId)];
    const title = cleanText(valueOf(action, own, 'title'), TITLE_LIMIT) || cleanText(extension.title, TITLE_LIMIT) || 'Extension';
    const badge = cleanText(valueOf(action, own, 'text'), BADGE_LIMIT);
    const popup = valueOf(action, own, 'popup');
    buttons.push({
      extensionId: extension.id,
      title,
      ...(badge === '' ? {} : { badge }),
      hasPopup: typeof popup === 'string' && popup !== '',
      iconUrl: iconUrl(extension.id, context.service, context.contentsId, valueOf(action, own, 'iconModified')),
    });
  }
  return buttons;
}
