import type { DecorationKind } from './types';

/**
 * The marks the app draws on lines (0047 section 5.3): the class each kind gets in `editor.css`, which colours it from the
 * tokens of 0035. w-monaco turns `DecorationSpec`s into Monaco decorations with these class names.
 */
export const DECORATION_CLASSES: Readonly<Record<DecorationKind, string>> = {
  'hunk-seen': 'agide-deco-hunk-seen',
  'hunk-unseen': 'agide-deco-hunk-unseen',
  thread: 'agide-deco-thread',
  'finding-danger': 'agide-deco-finding-danger',
  'finding-warning': 'agide-deco-finding-warning',
  'finding-info': 'agide-deco-finding-info',
  'agent-changed': 'agide-deco-agent-changed',
  'walk-focus': 'agide-deco-walk-focus',
};
