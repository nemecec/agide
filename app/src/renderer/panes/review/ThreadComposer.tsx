export interface ThreadComposerProps {
  readonly label: string;
  readonly initialText: string;
  /** The composer stores its first text after one second without typing, and on Cmd+Enter. */
  onChange(text: string): void;
  onSave(text: string): void;
  onCancel(): void;
}

/** The text area of a draft message (0047 section 5.8). w-review-ui builds it. */
export function ThreadComposer(_props: ThreadComposerProps) {
  return null;
}
