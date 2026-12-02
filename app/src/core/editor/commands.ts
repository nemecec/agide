import { z } from 'zod';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { resolveReviewSettings, type ReviewSettings, type ReviewSettingsInput } from '../review/settings';
import { resolveEditorSettings, type EditorSettings, type EditorSettingsInput } from './settings';

/**
 * The one command of the editor record that reads settings (0047 section 5.2). The renderer has no other way to read the profile's
 * settings, and the editor components, the file pane and the review pane need the font, the diff switches and the reading pace.
 * The user changes them in the profile's settings file, as `review.dwellMs` is changed today; no screen for them is part of the slice.
 */
export const EDITOR_COMMANDS = {
  editor_settings: {
    title: 'Editor and review settings',
    description: 'The resolved settings of the editor (font, wrap, model cap, the diff switches of the review) and the reading pace of the review.',
    input: z.object({}).strict(),
    ui: {},
    mcp: false,
    mcpExempt: "view settings of the user's editor; agents have no editor",
  },
} as const satisfies CommandTable;

export interface EditorSettingsView {
  readonly editor: EditorSettings;
  readonly review: Pick<ReviewSettings, 'dwellMs' | 'lineByLine'>;
}

export type EditorCommandHandlers = TableHandlers<typeof EDITOR_COMMANDS>;

/** Registers `editor_settings`; `settings` reads the profile's settings at each call. */
export function registerEditorCommands(registry: CommandRegistry, settings: () => { readonly editor?: EditorSettingsInput | undefined; readonly review?: ReviewSettingsInput | undefined }): () => void {
  const handlers: EditorCommandHandlers = {
    editor_settings: (): EditorSettingsView => {
      const current = settings();
      const review = resolveReviewSettings(current.review);
      return { editor: resolveEditorSettings(current.editor), review: { dwellMs: review.dwellMs, lineByLine: review.lineByLine } };
    },
  };
  return registerTable(registry, EDITOR_COMMANDS, handlers);
}
