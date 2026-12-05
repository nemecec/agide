import { useState, type Ref } from 'react';
import { Badge } from '../../../ui/Badge';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { EXTENSION_ICONS } from '../../../ui/icons';
import { Tooltip } from '../../../ui/Tooltip';
import type { ActionButtonModel } from './actionModel';
import './extensionActions.css';

export interface ExtensionActionButtonProps {
  readonly model: ActionButtonModel;
  /** The popup of this extension is open. */
  readonly expanded: boolean;
  readonly onActivate: (button: ActionButtonModel, element: HTMLElement) => void;
  readonly ref?: Ref<HTMLButtonElement>;
}

const NUMBER = /^\d+$/;

/** The badge text as a count when it is a number and as a dot otherwise; the button's name already holds the text, so the mark is hidden from assistive technology. */
function BadgeMark({ text }: { readonly text: string }) {
  return NUMBER.test(text) ? <Badge className="extension-action-badge" count={Number(text)} label="badge" aria-hidden="true" /> : <Badge className="extension-action-badge" label={text} aria-hidden="true" />;
}

/** The name of the button: the title and, when there is one, the badge, as text. */
export function nameOf(model: ActionButtonModel): string {
  return model.badge === undefined ? model.title : `${model.title}, ${model.badge}`;
}

/**
 * One extension's action. The icon comes from the library's `crx` scheme; when it cannot be loaded, the extension glyph
 * stands in. The title, the badge and the icon address are third-party text: they are set as attributes and text nodes only.
 * It is an item of the toolbar and takes the props of `ToolbarItem asChild`.
 */
export function ExtensionActionButton({ model, expanded, onActivate, ref, ...rest }: ExtensionActionButtonProps) {
  const [failedUrl, setFailedUrl] = useState<string | undefined>(undefined);
  const name = nameOf(model);
  const popup = model.hasPopup ? ({ 'aria-haspopup': 'dialog', 'aria-expanded': expanded } as const) : {};
  return (
    <Tooltip content={name} suspendViews>
      <button
        {...rest}
        {...popup}
        ref={ref}
        type="button"
        aria-label={name}
        className={cx('ui-icon-button', 'extension-action-button')}
        data-size="md"
        data-extension-id={model.extensionId}
        onClick={(event) => onActivate(model, event.currentTarget)}
      >
        {failedUrl === model.iconUrl ? <Icon icon={EXTENSION_ICONS.extension.icon} size="md" /> : <img className="extension-action-icon" src={model.iconUrl} alt="" draggable={false} onError={() => setFailedUrl(model.iconUrl)} />}
        {model.badge === undefined ? null : <BadgeMark text={model.badge} />}
      </button>
    </Tooltip>
  );
}
