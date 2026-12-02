/**
 * What `monacoModules.ts` leaves out of `editor.main.js` of Monaco (0047 section 5.2), and why. Each `match` is a part of
 * the import path or of the export line; `monacoModules.test.ts` reads this table to tell an intended gap from a contribution
 * that an upgrade moved. The language services stay out because they ship workers of several megabytes and the slice has no
 * IntelliSense; the others have no use in the app.
 */
export interface MonacoExclusion {
  readonly match: string;
  readonly reason: string;
}

export const MONACO_EXCLUSIONS: readonly MonacoExclusion[] = [
  { match: 'monaco-lsp-client', reason: 'the bundled language server client; language servers wait for R9' },
  { match: 'languages/features/typescript/', reason: 'the TypeScript language service and its worker' },
  { match: 'languages/features/css/', reason: 'the CSS language service and its worker' },
  { match: 'languages/features/html/', reason: 'the HTML language service and its worker' },
  { match: 'standaloneCommandsQuickAccess', reason: 'the command palette; the app has its own commands' },
  { match: 'iPadShowKeyboard', reason: 'a touch keyboard toggle' },
  { match: 'inspectTokens', reason: 'a developer tool' },
  { match: 'toggleHighContrast', reason: 'the app has its own contrast themes (0035)' },
];

/** The stylesheets of the codicon font that `editor.main.js` imports by a path the package's export map cannot name. */
export const MONACO_STYLESHEETS: readonly string[] = ['codicons/codicon/codicon.css', 'codicons/codicon/codicon-modifiers.css'];
