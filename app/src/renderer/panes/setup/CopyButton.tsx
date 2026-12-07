import { useEffect, useState } from 'react';
import { Button } from '../../ui/Button';
import { ACTION_ICONS } from '../../ui/icons';

/** Puts a text on the clipboard and says so for a moment. The label names what is copied, for assistive technology. */
export function CopyButton({ text, label = 'Copy', what }: { readonly text: string; readonly label?: string; readonly what?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (): void => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  return (
    <Button size="sm" icon={ACTION_ICONS.copy.icon} aria-label={what === undefined ? undefined : `${label} ${what}`} onClick={copy}>
      {copied ? 'Copied' : label}
    </Button>
  );
}
