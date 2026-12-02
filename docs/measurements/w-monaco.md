# Editor host (w-monaco)

Start: 2026-12-02T20:11:46Z
End: 2026-12-02T21:03:22Z

## Work

The step w-monaco of record 0047: the Monaco host of sections 5.2 and 5.3 and the renderer bundle scan of section 8, all under `app/src/renderer/editor` and `app/scripts`. The contract files of c-editor (`types.ts`, `modelUris.ts`, `theme.ts`, `options.ts`, `index.ts` and their tests) are unchanged.

- Loading. `monacoModules.ts` holds the curated imports: the editor API, every contribution of `editor.main.js` of Monaco 0.57.0 except the language server client, the TypeScript, CSS and HTML language services, the command palette, `iPadShowKeyboard`, `inspectTokens` and `toggleHighContrast` (the table in `monacoExclusions.ts`), every Monarch definition, the JSON mode, and the codicon stylesheets by a path into the package. `monacoModules.test.ts` reads `editor.main.js` of the installed package and compares import lines in both directions. `monacoLoader.ts` loads that module with `import()` on the first editor, keeps the promise, forgets a failed load, and sets `MonacoEnvironment.getWorker` so that `workerFor` picks the JSON worker for `json` and the editor worker for every other label. `monacoWorkers.ts` holds the `?worker` files.
- Theme. `cssColour.ts` reads the colour forms a browser computes (the legacy function and `color(srgb ...)`, which `color-mix` tokens give) and writes `#rrggbbaa`; `themeBridge.ts` builds the Monaco theme from the colour table of `theme.ts` through one hidden element and `getComputedStyle`, defines it as `agide-<theme id>-<scheme>` and sets it at the first load and at every change of the theme store. A token the page lacks leaves its colour to the base theme.
- Models and options. `models.ts` is the registry with reference counts and the cap; `editorConfig.ts` joins the contract options with the settings, the purpose and the mono font of the theme; `editorSettings.ts` reads `editor_settings` once; `editorHost.ts` loads Monaco, the settings and the registry together and gives components the `useEditorHost` hook.
- Components. `CodeEditor` and `DiffView` mount Monaco editors on registry models, follow their props, report changes, hand out the handles of `types.ts`, draw decorations (`decorations.ts`) and zones (`ViewZoneHost.tsx`), and release everything on unmount. `DiffView` keeps one diff editor when a side moves to another URI and swaps the pair of models. `editor.css` holds the marks and the zone styles from tokens only.
- Keys. `keymap.ts` unbinds `F1`, normalises accelerators, and holds the accepted clashes; `monacoDefaultKeys.ts` is a snapshot of the default bindings of the loaded Monaco, read from its keybinding service by the probe.
- Scan. `scripts/check-renderer-bundle.mjs` reads the output of the renderer build and the page: code built at run time, modules and workers from other origins or from `blob:` and `data:`, WebAssembly, the language service files of Monaco, a policy that allows any of those, remote sources in the page, and a size budget. `bundleScan.test.ts` covers the rules.
- Probe. Hidden Electron probes in `docs/measurements/w-monaco-probe` run the real components under the CSP of the app page (section "Probe").

## What took long

- View zones and models. A zone needs a model: Monaco ignores `changeViewZones` on an editor without one and drops its zones when the model changes. The first version of the model swap in `DiffView` added zones before the models were set, and the probe showed no zone. The zone targets of `DiffView` now exist only while a pair of models is set, and carry a generation that makes the host add every zone again.
- Heap growth. The 20-cycle leak probe of P76 looked flat; 120 cycles show that a Monaco diff editor keeps about 0.2 MB of JS heap for each create and dispose, with or without the components of this step. The cause was bisected with Monaco alone (section "Probe").
- A script-src violation in the page at start, which turned out to be zod (section "Findings").

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Model cap | the least recently used model without a holder goes first | a release disposes at once, so no model is ever without a holder; a new URI at the cap is refused with `ModelLimitError`, and `CodeEditor` and `DiffView` show its message in a `role="alert"` box and try again when the registry disposes another model (fix step); `DiffView` checks the room for both of its models before it takes one | the cap rule and the holder rule of section 5.2 only fit together when no model waits without a holder; a model kept after its pane closes would bring back an unsaved buffer |
| `MONACO_CONTRIBUTIONS` list | a list that a unit test compares with `editor.main.js` | the import lines of `monacoModules.ts` are the list; `monacoExclusions.ts` names what is left out and why | one source of truth, compared in both directions |
| Codicon stylesheets | imported like the rest | imported by a relative path into `node_modules/monaco-editor/esm`, first and last | the export map of the package adds `.js` to every subpath, so a CSS file cannot be named through it |
| `ViewZoneHostProps` | `{ zones }` | `{ zones, targets }` with an optional generation | the host must reach the editors; the stub is not a contract file |
| Label of a decoration | text for the screen reader and the hover | the gutter tooltip, a plain string | a hover message is rendered as Markdown, and the label may be agent text |
| Zone node | a node that holds the children | a zone node with a content element inside; the portal renders into the content element inside a wrapper whose React `onKeyDown` stops the keys of text fields (fix step), the height follows the content element (two pixels of border included) | the content element can be measured while Monaco fixes the height of the zone node |
| Keys | Monaco keeps its editing keys; a test fails on a clash | the test reads the accelerators from `docs/parity.md` (kept in step by the module-graph test) and the review keymap, and compares them with a snapshot of Monaco's defaults; the accelerators of finding 2 clash today and are accepted with a reason (section "Findings") | no accelerator is wired to a menu yet, so nothing is shadowed today |
| `F1` | off | an unbinding rule at load, although the build has no command palette | the record names it; the probe shows the rule |
| Bundle scan | `new Function(`, `eval(`, `http:` and `https:` module URLs | those, plus a call of `Function` with code in it (an empty-string feature test of a library passes), code in a timer string, blob and data workers, WebAssembly, the indirect forms of eval (`(0,eval)(...)`, `window.eval(...)`), the language service files, a size budget, and the policy and the sources of the page | the scan has to be real: a policy that allows `unsafe-eval` or a TypeScript worker must fail it |
| Test support | not named | `fakeMonaco.setup.ts`, a stand-in for the Monaco calls that `CodeEditor` and `DiffView` make; the `.setup.ts` name keeps it out of coverage | the wiring is tested without a browser; what Monaco does is shown by the probe |
| `check:bundle` | script entry | `node scripts/check-renderer-bundle.mjs [directory]`; the `package.json` entry is i-editor's | the file is not mine |
| e2e specs | none for this row after c-editor | none | section 13 moved them to i-editor |

## Files outside the row that were touched

| File | Change | Reason |
|---|---|---|
| `docs/measurements/w-monaco-probe/` | the sources of the hidden Electron probe (`main.cjs`, `build.mjs`, `run.mjs`, `src/entry.tsx`, `src/samples.ts`) | the probes of the row must survive the removal of the temporary folder; i-editor may move them under `scripts/` |

No other file outside the row was changed. `docs/parity.md` is unchanged.

## Probe

`docs/measurements/w-monaco-probe` builds a page from a copy of `app/src` with the electron-vite of `app/node_modules` (renderer only, minified, `worker.format` `es`), under the Content-Security-Policy that it reads from `app/src/renderer/index.html`, and runs one scenario per hidden Electron process: `AGIDE_HIDDEN=1`, the web preferences of the app window (context isolation, sandbox, no Node integration, no preload), every permission denied, every request that is not `file:`, `data:` or `blob:` cancelled and recorded, a user data folder of its own that the script removes, a fixed environment, and a process that quits itself. Usage, with a scratch folder outside the repository:

```
node docs/measurements/w-monaco-probe/build.mjs <scratch> app
node docs/measurements/w-monaco-probe/run.mjs <scratch> app baseline cspWorkers zones theme keys leaks:120 leaksSwap:120 diffSwitch:100 leaksPlain:120:diff leaksPlain:120:editor
```

The scenarios mount the real `CodeEditor` and `DiffView` and drive them with synthetic pointer and key events and `webContents.insertText` (a hidden window gets no real input).

### Workers, policy, options (`baseline`, `cspWorkers`)

| Check | Result |
|---|---|
| Monaco at the start of the page | not requested: the files loaded before any editor are the page script and its stylesheet; `monacoModules`, `editor.api`, the Monarch chunks, the JSON mode and the codicon font load with the first editor |
| Workers asked for under `worker-src 'self'` | labels `editorWorkerService` and `json`; the diff of 12 changes was computed and the JSON model got a marker, so both module workers ran from files of the build; the label `typescript` is answered with the editor worker |
| Remote requests, permission requests, console messages | none |
| Policy violations | one `script-src` violation for `eval`, at the same place of the page script with Monaco and without it (section "Findings"); none from Monaco or its workers |
| Languages of `EDITOR_LANGUAGES` that Monaco does not know | none |
| Options read back from a real editor | `links` false, `contextmenu` false, `renderControlCharacters` true, quick suggestions off, code lens off, minimap off, sticky scroll on for code, `fixedOverflowWidgets` true, font 13 px on 18 px in the `font.mono` stack of the theme |
| Trojan-source text (bidirectional controls, a confusable letter, a zero-width character) in a read-only editor | Unicode highlight marks drawn: two, and two control-character marks |
| Models left after the editors unmount | none |

### Zones, focus and keys (`zones`)

A thread-like zone (text area and a button) in the modified side of a diff view, a writable editor with the same zone, keys dispatched with key codes.

| Check | Result |
|---|---|
| Click into the text area | not prevented; the text area has the focus and the editor has none; the typed text (`insertText`) reaches the field and not the model |
| Focus after scrolling the editor by 120 px, after resizing the host from 1000 by 600 to 700 by 450, after switching to inline | the text area keeps the focus, stays connected, and is the same element |
| J, K, Backspace, Delete, Arrow Down, Enter, Escape, Cmd+Z typed in the text area | no binding fired (J and K were bound on the editor with `addCommand`), the model is unchanged, no default prevented, the focus stays |
| J and K from the button in the zone | the bindings fire: a key that is not text entry reaches the editor |
| The same keys in a writable editor | the model is unchanged and the J binding does not fire |
| The text area grows from two to eight rows | the zone node follows the content (69 px to 162 px, the content being 160 px and its border two), and the next line moves by 93 px |
| Zone moved to another line, then removed from the list | the element and the focus stay; the zone is under the new line; no zone node is left after the removal |
| Switch to the next pair of models in one diff editor (same zone id, and another id) | the zone is drawn again in the editor, 69 px high, and the diff editor is the same one |

### Theme (`theme`)

| Check | Result |
|---|---|
| Computed forms of the tokens | `surface.content` as the legacy function (`rgb(255, 255, 255)`); `surface.hover` and `scrollbar.thumb`, which are `color-mix` tokens, as `color(srgb 0.113725 0.113725 0.121569 / 0.06)` and `... / 0.25`; the parser reads both |
| The colour table | every colour of the table of `theme.ts` is resolved (none missing) in light and dark; the removed and inserted text colours are the mixes (`#bfd9c6ff` for inserted text in light) |
| Editor background against the token | equal in light (`rgb(255, 255, 255)`), in dark (`rgb(27, 27, 30)`), back in light, and with increased contrast |
| Same theme id, other tokens (an accent chosen under System dark) | the theme is defined again under the same name and takes effect: the cursor colour of the table changes from `#6eb0ffff` to `#ff665eff`, and the cursor element of the editor shows the accent when it returns to light |

### Models and heap (`leaks`, `leaksSwap`, `diffSwitch`, `leaksPlain`)

Heap after two garbage collections, in MB, at each quarter of the cycles. In the component runs the page held 25 DOM nodes at every reading, and no model, editor or diff editor was left.

| Run | 1st quarter | 2nd | 3rd | 4th |
|---|---|---|---|---|
| Components: 120 cycles of a `CodeEditor` and a `DiffView` with zones, mounted and unmounted | 27.6 | 33.9 | 39.9 | 45.9 |
| Monaco alone, 120 cycles of a diff editor and two models | 25.7 | 31.5 | 37.0 | 42.6 |
| Monaco alone, 120 cycles of an editor and a model | 18.8 | 18.9 | 19.0 | 19.1 |
| One diff editor, a new pair of models set in turn (120) | 22.1 | 23.5 | 25.0 | 26.3 |
| `DiffView` switched over 100 pairs (the component) | 22.2 | 23.7 | 24.9 | 26.1 |

An editor and its model keep nothing. Creating and disposing a diff editor keeps about 0.2 MB each time in Monaco itself, whether the URIs repeat or not and with or without `hideUnchangedRegions` and inline mode; setting a new pair of models in one diff editor keeps about a quarter of that. `DiffView` therefore keeps its diff editor across URIs (the review switches files).

### Keys (`keys`)

The keybinding service of the loaded Monaco lists its default bindings; the table `monacoDefaultKeys.ts` matches the live list with no difference. `F1` shows the rule with no command that `applyDisabledKeys` adds, and no quick-input widget appears. Review letters (J, K, N, C, M, V, U) have no default binding.

## Findings that concern other steps

1. A `script-src` violation for `eval` appears at the start of the page, before any editor, and Monaco adds none. It comes from zod 4, which tests with `Function("")` whether the policy allows code generation and falls back when it does not; the theme store validates a theme with zod at the start. The built renderer of the app today contains that call. An e2e check of "no CSP violation is logged" has to allow this one, or the renderer entry sets `z.config({ jitless: true })` before the first parse (`renderer/main.tsx`, not in this row). The bundle scan lets an empty-string `Function(...)` call pass for this reason.
2. These accelerators of the command registry are also default bindings of Monaco: `CmdOrCtrl+Z` of `layout_undo`, `F2` of `ui_rename_node` and `CmdOrCtrl+Backspace` of `ui_remove_node`. Nothing wires accelerators to a menu today (no file under `src/main` or `src/renderer` reads `ui.accelerator`), so no key is shadowed. When one is wired as an application menu accelerator, Electron runs it before the editor, so the menu item must stay inactive while an editor has the focus, above all Cmd+Z, which would take undo from the editor.
3. The review keys Enter, Escape, F7 and Shift+F7 are also bound by Monaco under conditions (widgets open, a selection, the diff editor for F7); Cmd+Enter only in a writable editor. They are listed with reasons in `keymap.ts`.
4. The renderer output of `pnpm build` with the file pane of w-files in the tree is 7.0 MB in 94 files (Monaco: `editor.api` 2.7 MB, `monacoModules` 1.2 MB, the Monarch chunks, the editor worker and the JSON worker; the application chunk is unchanged at 1.5 MB). The scan passes on it, and on the probe build.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run src/renderer/editor` on the host (the pure tests of this folder and the contract tests in it) | 17 files, 143 tests: pass |
| `docker-suite.sh src/renderer/editor` | 17 files, 143 tests: pass |
| `docker-suite.sh` (whole suite) | 7 files and 12 tests fail, the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor` (1), `ProcessSweep` (2), `main/modules/review` (5); no file of this step and no file of the other builders fails |
| `docker-suite.sh --coverage src/renderer/editor` | pass; folder `renderer/editor`: statements 97.37, branches 93.17, functions 93.66, lines 98.51 (Linux; the files listed under Coverage lines are 0 or partial) |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build` (host), then `node scripts/check-renderer-bundle.mjs` | build pass; scan ok on `out/renderer` (94 files, 7,027 KB) and on the probe build (94 files) |
| the scan on a seeded folder (a page with `unsafe-eval`, `blob:` and a remote script, `new Function`, a remote `importScripts`, a wasm file and a `ts.worker` file) and on a missing folder | exit 1 with a finding for each seeded problem; exit 2 with the reason |
| the probe scenarios above | run on the final code; the table "Models and heap" was run on it as well |
| `docker-mutate.sh` for each entry below | 76 entries: 76 killed, 0 survived; a control run with from and to equal survived, so the harness runs the tests; a first run had survivors: a test that clamped nothing visible (the mix share) and an equivalent mutation, both replaced |

The e2e run, the visual check and the coverage thresholds stay with the coordinator and i-editor.

## Mutation entries for i-editor

Each entry is in the form of `scripts/mutation-checks.mjs` (name, file, from, to, tests); the constants name the test files. All killed.

```js
const W_MONACO_MONACOMODULES = ["src/renderer/editor/monacoModules.test.ts"];
const W_MONACO_MONACOLOADER = ["src/renderer/editor/monacoLoader.test.ts"];
const W_MONACO_THEMEBRIDGE = ["src/renderer/editor/themeBridge.test.ts"];
const W_MONACO_CSSCOLOUR = ["src/renderer/editor/cssColour.test.ts"];
const W_MONACO_MODELS = ["src/renderer/editor/models.test.ts"];
const W_MONACO_DECORATIONS = ["src/renderer/editor/decorations.test.ts"];
const W_MONACO_VIEWZONEHOST = ["src/renderer/editor/ViewZoneHost.test.ts"];
const W_MONACO_EDITORCONFIG_DIFFVIEW = ["src/renderer/editor/editorConfig.test.ts", "src/renderer/editor/DiffView.test.ts"];
const W_MONACO_EDITORCONFIG = ["src/renderer/editor/editorConfig.test.ts"];
const W_MONACO_KEYMAP = ["src/renderer/editor/keymap.test.ts"];
const W_MONACO_CODEEDITOR = ["src/renderer/editor/CodeEditor.test.ts"];
const W_MONACO_DIFFVIEW = ["src/renderer/editor/DiffView.test.ts"];
const W_MONACO_EDITORSETTINGS = ["src/renderer/editor/editorSettings.test.ts"];
const W_MONACO_EDITORHOST = ["src/renderer/editor/editorHost.test.ts"];
const W_MONACO_BUNDLESCAN = ["src/renderer/editor/bundleScan.test.ts"];

  { name: "w-monaco imports: a contribution of editor.main.js is dropped", file: "src/renderer/editor/monacoModules.ts", from: "import 'monaco-editor/editor/contrib/find/browser/findController.js';\n", to: "", tests: W_MONACO_MONACOMODULES },
  { name: "w-monaco imports: the TypeScript language service is imported", file: "src/renderer/editor/monacoModules.ts", from: "import 'monaco-editor/languages/features/json/register.js';\n", to: "import 'monaco-editor/languages/features/json/register.js';\nimport 'monaco-editor/languages/features/typescript/register.js';\n", tests: W_MONACO_MONACOMODULES },
  { name: "w-monaco imports: a Monarch definition is not registered", file: "src/renderer/editor/monacoModules.ts", from: "import 'monaco-editor/languages/definitions/kotlin/register.js';\n", to: "", tests: W_MONACO_MONACOMODULES },
  { name: "w-monaco imports: the JSON mode is dropped", file: "src/renderer/editor/monacoModules.ts", from: "import 'monaco-editor/languages/features/json/register.js';\n", to: "", tests: W_MONACO_MONACOMODULES },
  { name: "w-monaco imports: the command palette is imported", file: "src/renderer/editor/monacoModules.ts", from: "import 'monaco-editor/editor/common/standaloneStrings.js';\n", to: "import 'monaco-editor/editor/common/standaloneStrings.js';\nimport 'monaco-editor/editor/standalone/browser/quickAccess/standaloneCommandsQuickAccess.js';\n", tests: W_MONACO_MONACOMODULES },
  { name: "w-monaco loader: every label gets the editor worker", file: "src/renderer/editor/monacoLoader.ts", from: "deps.createWorker(workerFor(label))", to: "deps.createWorker('editor')", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco loader: every label gets the json worker", file: "src/renderer/editor/monacoLoader.ts", from: "deps.createWorker(workerFor(label))", to: "deps.createWorker('json')", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco loader: the loaded Monaco is not kept", file: "src/renderer/editor/monacoLoader.ts", from: "if (loading !== undefined) return loading;\n", to: "", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco loader: a failed load is kept", file: "src/renderer/editor/monacoLoader.ts", from: ".catch((error: unknown) => {\n      loading = undefined;\n", to: ".catch((error: unknown) => {\n", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco loader: the setup is skipped", file: "src/renderer/editor/monacoLoader.ts", from: "      deps.setup(monaco);\n", to: "", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco loader: the environment is set after the import", file: "src/renderer/editor/monacoLoader.ts", from: "  deps.scope.MonacoEnvironment = { getWorker: (_id, label) => deps.createWorker(workerFor(label)) };\n  const started = deps\n    .importModules()", to: "  const started = deps\n    .importModules()", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco theme: the theme does not inherit the base", file: "src/renderer/editor/themeBridge.ts", from: "return { base: monacoBase(scheme), inherit: true, rules: [],", to: "return { base: monacoBase(scheme), inherit: false, rules: [],", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: a colour that cannot be read is kept as an empty value", file: "src/renderer/editor/themeBridge.ts", from: ".filter(([, value]) => value !== '')", to: ".filter(() => true)", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: the new theme is defined but not set", file: "src/renderer/editor/themeBridge.ts", from: "    monaco.editor.setTheme(name);\n", to: "", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: the bridge does not follow the theme store", file: "src/renderer/editor/themeBridge.ts", from: "  const stop = deps.subscribe(apply);", to: "  const stop = () => undefined;", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: the scheme of the id is always dark", file: "src/renderer/editor/themeBridge.ts", from: "const name = monacoThemeId(resolved.id, resolved.scheme);", to: "const name = monacoThemeId(resolved.id, 'dark');", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: the probe element stays visible", file: "src/renderer/editor/themeBridge.ts", from: "probe.style.visibility = 'hidden';", to: "", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco theme: a token the page lacks is read from the inherited colour", file: "src/renderer/editor/themeBridge.ts", from: "view.getComputedStyle(doc.documentElement).getPropertyValue(name).trim() === ''", to: "false", tests: W_MONACO_THEMEBRIDGE },
  { name: "w-monaco colour: a mix share over a hundred is not limited", file: "src/renderer/editor/cssColour.ts", from: "const share = clamp(percent, 0, 100) / 100;", to: "const share = percent / 100;", tests: W_MONACO_CSSCOLOUR },
  { name: "w-monaco colour: the srgb form is read as 0 to 255", file: "src/renderer/editor/cssColour.ts", from: "const scale = kind === 'color' ? 255 : 1;", to: "const scale = 1;", tests: W_MONACO_CSSCOLOUR },
  { name: "w-monaco colour: another colour space is read as srgb", file: "src/renderer/editor/cssColour.ts", from: "if (parts[0] !== 'srgb') return undefined;", to: "", tests: W_MONACO_CSSCOLOUR },
  { name: "w-monaco colour: the alpha is dropped from the hex form", file: "src/renderer/editor/cssColour.ts", from: "${hexByte(colour.b)}${hexByte(colour.a * 255)}`;", to: "${hexByte(colour.b)}ff`;", tests: W_MONACO_CSSCOLOUR },
  { name: "w-monaco models: the cap allows one model more", file: "src/renderer/editor/models.ts", from: "if (slots.size >= maxModels()) throw", to: "if (slots.size > maxModels()) throw", tests: W_MONACO_MODELS },
  { name: "w-monaco models: the last release does not dispose", file: "src/renderer/editor/models.ts", from: "          if (held.holders > 0) return;", to: "          return;", tests: W_MONACO_MODELS },
  { name: "w-monaco models: the first release disposes a shared model", file: "src/renderer/editor/models.ts", from: "          if (held.holders > 0) return;", to: "          if (held.holders > 1) return;", tests: W_MONACO_MODELS },
  { name: "w-monaco models: a holder can release twice", file: "src/renderer/editor/models.ts", from: "          if (released) return;\n", to: "", tests: W_MONACO_MODELS },
  { name: "w-monaco models: a released URI stays registered", file: "src/renderer/editor/models.ts", from: "          slots.delete(uri);\n", to: "", tests: W_MONACO_MODELS },
  { name: "w-monaco decorations: a thread does not shade its lines", file: "src/renderer/editor/decorations.ts", from: "? { isWholeLine: true, className: THREAD_RANGE_CLASS, linesDecorationsClassName: gutter }", to: "? { linesDecorationsClassName: gutter }", tests: W_MONACO_DECORATIONS },
  { name: "w-monaco decorations: the label is a markdown hover", file: "src/renderer/editor/decorations.ts", from: "options.linesDecorationsTooltip = spec.label;", to: "options.hoverMessage = spec.label;", tests: W_MONACO_DECORATIONS },
  { name: "w-monaco decorations: a reversed range is kept", file: "src/renderer/editor/decorations.ts", from: ".filter((spec) => spec.startLine >= 1 && spec.endLine >= spec.startLine)", to: ".filter((spec) => spec.startLine >= 1)", tests: W_MONACO_DECORATIONS },
  { name: "w-monaco decorations: a selection that ends at column one takes the next line", file: "src/renderer/editor/decorations.ts", from: "!empty && endColumn === 1 && endLine > startLine ? endLine - 1 : endLine", to: "endLine", tests: W_MONACO_DECORATIONS },
  { name: "w-monaco zone: a text area is not text entry", file: "src/renderer/editor/ViewZoneHost.tsx", from: "target instanceof HTMLTextAreaElement || ", to: "", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: the zone suppresses the mouse down", file: "src/renderer/editor/ViewZoneHost.tsx", from: "heightInPx: spec.heightHint ?? DEFAULT_HEIGHT, domNode: node }", to: "heightInPx: spec.heightHint ?? DEFAULT_HEIGHT, domNode: node, suppressMouseDown: true }", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: an unchanged height is laid out again", file: "src/renderer/editor/ViewZoneHost.tsx", from: "if (zoneId === undefined || height === entry.definition.heightInPx) return;", to: "if (zoneId === undefined) return;", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: a moved zone is not laid out", file: "src/renderer/editor/ViewZoneHost.tsx", from: "if (zoneId !== undefined) target.changeViewZones((accessor) => accessor.layoutZone(zoneId));", to: "", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: the original side takes every zone", file: "src/renderer/editor/ViewZoneHost.tsx", from: "spec.side === 'original' && targets.original !== undefined ? targets.original : targets.modified", to: "targets.original ?? targets.modified", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: the zones stay in the editor on unmount", file: "src/renderer/editor/ViewZoneHost.tsx", from: "    () => () => {\n      for (const entry of entries.current.values()) detach(entry);\n    },", to: "    () => () => {\n    },", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: the height observer is not disconnected", file: "src/renderer/editor/ViewZoneHost.tsx", from: "  entry.observer?.disconnect();\n", to: "", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco options: a review ignores whitespace when the pane says so", file: "src/renderer/editor/editorConfig.ts", from: "config.purpose === 'reviewing' ? false : config.ignoreTrimWhitespace", to: "config.ignoreTrimWhitespace", tests: W_MONACO_EDITORCONFIG_DIFFVIEW },
  { name: "w-monaco options: a pane cannot override the wrap", file: "src/renderer/editor/editorConfig.ts", from: "wordWrap: config.wordWrap ?? purpose.wordWrap,", to: "wordWrap: purpose.wordWrap,", tests: W_MONACO_EDITORCONFIG },
  { name: "w-monaco options: the font does not come from the token", file: "src/renderer/editor/editorConfig.ts", from: "tokens['font.mono'] ?? 'Menlo, monospace'", to: "'Menlo, monospace'", tests: W_MONACO_EDITORCONFIG },
  { name: "w-monaco keys: F1 stays bound", file: "src/renderer/editor/keymap.ts", from: "MONACO_DISABLED_KEYS: readonly string[] = ['F1'];", to: "MONACO_DISABLED_KEYS: readonly string[] = [];", tests: W_MONACO_KEYMAP },
  { name: "w-monaco keys: modifiers keep the written order", file: "src/renderer/editor/keymap.ts", from: "const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Cmd'] as const;", to: "const MODIFIER_ORDER = ['Cmd', 'Alt', 'Shift', 'Ctrl'] as const;", tests: W_MONACO_KEYMAP },
  { name: "w-monaco keys: CmdOrCtrl is not Cmd", file: "src/renderer/editor/keymap.ts", from: "  cmdorctrl: 'Cmd',\n", to: "", tests: W_MONACO_KEYMAP },
  { name: "w-monaco keys: a clash is accepted without a reason", file: "src/renderer/editor/keymap.ts", from: "{ chord: 'F2', reason: 'ui_rename_node acts on the tree; Monaco binds F2 to rename only with a rename provider, and the build has none.' },\n", to: "", tests: W_MONACO_KEYMAP },
  { name: "w-monaco keys: Monaco undo is missing from the table", file: "src/renderer/editor/monacoDefaultKeys.ts", from: "'Cmd+Z', ", to: "", tests: W_MONACO_KEYMAP },
  { name: "w-monaco editor: an external value is reported as a change", file: "src/renderer/editor/CodeEditor.tsx", from: "        if (!applying.current) latest.current.onChange", to: "        if (true) latest.current.onChange", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco editor: the model is not released on unmount", file: "src/renderer/editor/CodeEditor.tsx", from: "      created.dispose();\n      lease.holder.release();", to: "      created.dispose();", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco editor: Cmd+S is not bound", file: "src/renderer/editor/CodeEditor.tsx", from: "    created.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => latest.current.onSave?.());\n", to: "", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco editor: the value is applied even when it is the model text", file: "src/renderer/editor/CodeEditor.tsx", from: "if (model === null || model === undefined || model.getValue() === props.value) return;", to: "if (model === null || model === undefined) return;", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco editor: the editor is not disposed on unmount", file: "src/renderer/editor/CodeEditor.tsx", from: "      created.dispose();\n", to: "", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco editor: a model limit shows no message", file: "src/renderer/editor/CodeEditor.tsx", from: "      setRefusal(refusalOf(error));\n      return;\n    }\n    setRefusal(undefined);", to: "      return;\n    }\n    setRefusal(undefined);", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco diff: an unchanged range is reported again", file: "src/renderer/editor/DiffView.tsx", from: "      if (key === last) return;\n", to: "", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the first model is kept when the second is refused", file: "src/renderer/editor/DiffView.tsx", from: "      original.holder.release();\n      setRefusal", to: "      setRefusal", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the review is built as a compare view", file: "src/renderer/editor/DiffView.tsx", from: "    purpose: props.purpose,\n    sideBySide", to: "    purpose: 'compare',\n    sideBySide", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: a new text of a side is not put into the model", file: "src/renderer/editor/DiffView.tsx", from: "if (model !== undefined && model.getValue() !== side.text) model.setValue(side.text);", to: "", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the decorations of both sides go to the modified editor", file: "src/renderer/editor/DiffView.tsx", from: "const collection = mounted.getOriginalEditor().createDecorationsCollection", to: "const collection = mounted.getModifiedEditor().createDecorationsCollection", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the listeners are not taken off", file: "src/renderer/editor/DiffView.tsx", from: "      for (const listener of listeners) listener.dispose();\n      created.dispose();", to: "      created.dispose();", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco zone: zones are not added again for a new generation of targets", file: "src/renderer/editor/ViewZoneHost.tsx", from: "if (entry.target !== target || entry.generation !== targets.generation) {", to: "if (entry.target !== target) {", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: zones stay stale when the targets go away", file: "src/renderer/editor/ViewZoneHost.tsx", from: "      for (const entry of entries.current.values()) detach(entry);\n      return;\n    }\n    for (const spec of zones) {", to: "      return;\n    }\n    for (const spec of zones) {", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco diff: the zones are not drawn again for the next pair", file: "src/renderer/editor/DiffView.tsx", from: ", generation: generation.current });", to: " });", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the pair of models is not cleared before the swap", file: "src/renderer/editor/DiffView.tsx", from: "if (!gone.current.has(mounted)) mounted.setModel(null);", to: "", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: a disposed diff editor is asked to clear its model", file: "src/renderer/editor/DiffView.tsx", from: "if (!gone.current.has(mounted)) mounted.setModel(null);", to: "mounted.setModel(null);", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco settings: a failed read is not replaced by the defaults", file: "src/renderer/editor/editorSettings.ts", from: "return result.ok ? result.value.editor : DEFAULT_EDITOR_SETTINGS;", to: "return result.ok ? result.value.editor : (undefined as never);", tests: W_MONACO_EDITORSETTINGS },
  { name: "w-monaco settings: the settings are read at every editor", file: "src/renderer/editor/editorSettings.ts", from: "loading ??= (async () => {", to: "loading = (async () => {", tests: W_MONACO_EDITORSETTINGS },
  { name: "w-monaco host: the model cap is a constant", file: "src/renderer/editor/editorHost.ts", from: "() => settings.maxModels,", to: "() => 20,", tests: W_MONACO_EDITORHOST },
  { name: "w-monaco host: a failed load is kept", file: "src/renderer/editor/editorHost.ts", from: "    .catch((error: unknown) => {\n      hosting = undefined;\n", to: "    .catch((error: unknown) => {\n", tests: W_MONACO_EDITORHOST },
  { name: "w-monaco bundle: new Function is not looked for", file: "scripts/check-renderer-bundle.mjs", from: "pattern: /new\\s+Function\\s*\\(/gu", to: "pattern: /new\\s+Fnction\\s*\\(/gu", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: a Function call with code is allowed", file: "scripts/check-renderer-bundle.mjs", from: "allow: (text, end) => /^(?:``|\"\"|'')\\s*\\)/u.test(text.slice(end)),", to: "allow: () => true,", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: a remote module is allowed", file: "scripts/check-renderer-bundle.mjs", from: "(?:https?:)?\\/\\//gu, detail: 'loads a module", to: "(?:https?:)\\/\\//gu, detail: 'loads a module", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: unsafe-eval in the policy is allowed", file: "scripts/check-renderer-bundle.mjs", from: "if (value === \"'unsafe-eval'\" || value === \"'wasm-unsafe-eval'\")", to: "if (value === \"'wasm-unsafe-eval'\")", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: worker-src may allow more than self", file: "scripts/check-renderer-bundle.mjs", from: "if (directives.get('worker-src')?.join(' ') !== \"'self'\")", to: "if (directives.get('worker-src') === undefined)", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: the language service workers are not looked for", file: "scripts/check-renderer-bundle.mjs", from: "if (SERVICE_FILES.test(file.path)) findings.push", to: "if (false) findings.push", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: a wasm file is allowed", file: "scripts/check-renderer-bundle.mjs", from: "if (/\\.wasm$/iu.test(file.path)) findings.push", to: "if (false) findings.push", tests: W_MONACO_BUNDLESCAN },
```

Added by the fix step; each was run with `docker-mutate.sh` and is killed. The entries of the first block whose text changed with the fix (`CodeEditor.tsx` and `DiffView.tsx` take the refusal as `setRefusal(refusalOf(error))`) are updated in place above, and the two entries for the native listener on the zone node are removed with the listener (see the Fix step).

```js
const W_MONACO_CODEEDITOR_EDITORCONFIG = ["src/renderer/editor/CodeEditor.test.ts", "src/renderer/editor/editorConfig.test.ts"];
const W_MONACO_MODELS_CODEEDITOR = ["src/renderer/editor/models.test.ts", "src/renderer/editor/CodeEditor.test.ts"];
const W_MONACO_CODEEDITOR_DIFFVIEW = ["src/renderer/editor/CodeEditor.test.ts", "src/renderer/editor/DiffView.test.ts"];
const W_MONACO_MONACOSETUP = ["src/renderer/editor/monacoSetup.test.ts"];
const W_MONACO_UNTRUSTEDTEXT = ["src/renderer/editor/untrustedText.test.ts"];

  { name: "w-monaco diff: the decorations of the old side are not drawn again for the next pair", file: "src/renderer/editor/DiffView.tsx", from: "[mounted, zoneTargets, originalDecorations]", to: "[mounted, originalDecorations]", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco diff: the decorations of the new side are not drawn again for the next pair", file: "src/renderer/editor/DiffView.tsx", from: "[mounted, zoneTargets, modifiedDecorations]", to: "[mounted, modifiedDecorations]", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco zone: no key stop for text fields", file: "src/renderer/editor/ViewZoneHost.tsx", from: " onKeyDown={stopTextEntryKeys}", to: "", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco zone: the key stop covers every key target", file: "src/renderer/editor/ViewZoneHost.tsx", from: "export function stopTextEntryKeys(event: ReactKeyboardEvent): void {\n  if (isTextEntry(event.target)) event.stopPropagation();", to: "export function stopTextEntryKeys(event: ReactKeyboardEvent): void {\n  event.stopPropagation();", tests: W_MONACO_VIEWZONEHOST },
  { name: "w-monaco code: a change of read-only alone is not applied", file: "src/renderer/editor/CodeEditor.tsx", from: "[mounted, host, props.purpose, props.readOnly, props.wordWrap]", to: "[mounted, host, props.purpose, props.wordWrap]", tests: W_MONACO_CODEEDITOR_EDITORCONFIG },
  { name: "w-monaco code: a change of the wrap alone is not applied", file: "src/renderer/editor/CodeEditor.tsx", from: "[mounted, host, props.purpose, props.readOnly, props.wordWrap]", to: "[mounted, host, props.purpose, props.readOnly]", tests: W_MONACO_CODEEDITOR_EDITORCONFIG },
  { name: "w-monaco code: an editor refused at the cap does not retry", file: "src/renderer/editor/CodeEditor.tsx", from: "[host, props.uri, slotAttempt]", to: "[host, props.uri]", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco diff: a pair refused at the cap does not retry", file: "src/renderer/editor/DiffView.tsx", from: "[mounted, host, originalUri, modifiedUri, slotAttempt]", to: "[mounted, host, originalUri, modifiedUri]", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco retry: a refused editor does not listen for free slots", file: "src/renderer/editor/useSlotRetry.ts", from: "if (models === undefined || !waiting) return;", to: "if (models === undefined || waiting) return;", tests: W_MONACO_CODEEDITOR },
  { name: "w-monaco retry: only the cap is retried", file: "src/renderer/editor/useSlotRetry.ts", from: "retry: error instanceof ModelLimitError", to: "retry: false", tests: W_MONACO_CODEEDITOR_DIFFVIEW },
  { name: "w-monaco models: a disposed model does not tell the listeners", file: "src/renderer/editor/models.ts", from: "          for (const listener of [...listeners]) listener();\n", to: "", tests: W_MONACO_MODELS_CODEEDITOR },
  { name: "w-monaco models: the room check lets one model too many in", file: "src/renderer/editor/models.ts", from: "if (slots.size + fresh.size > maxModels()) throw", to: "if (slots.size + fresh.size >= maxModels()) throw", tests: W_MONACO_MODELS },
  { name: "w-monaco models: a held URI counts as new in the room check", file: "src/renderer/editor/models.ts", from: "uris.filter((uri) => !slots.has(uri))", to: "uris.filter(() => true)", tests: W_MONACO_MODELS },
  { name: "w-monaco diff: the pair is not checked for room before a model is taken", file: "src/renderer/editor/DiffView.tsx", from: "      models.assertRoom([originalUri, modifiedUri]);\n", to: "", tests: W_MONACO_DIFFVIEW },
  { name: "w-monaco links: the opener leaves the link to the next opener", file: "src/renderer/editor/monacoSetup.ts", from: "open: () => Promise.resolve(true)", to: "open: () => Promise.resolve(false)", tests: W_MONACO_MONACOSETUP },
  { name: "w-monaco links: the setup registers no opener", file: "src/renderer/editor/monacoSetup.ts", from: "  refuseLinks(monaco);\n}", to: "}", tests: W_MONACO_MONACOSETUP },
  { name: "w-monaco links: the loader does not use the setup of the app", file: "src/renderer/editor/monacoLoader.ts", from: "  setup: setupMonaco,", to: "  setup: () => undefined,", tests: W_MONACO_MONACOLOADER },
  { name: "w-monaco bundle: eval through a comma expression passes", file: "scripts/check-renderer-bundle.mjs", from: "/\\(\\s*0\\s*,\\s*eval\\s*\\)/gu", to: "/\\(\\s*0\\s*,\\s*evalx\\s*\\)/gu", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: eval on self passes", file: "scripts/check-renderer-bundle.mjs", from: "(?:globalThis|window|self)", to: "(?:globalThis|window)", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco bundle: a spaced member eval is a plain eval call", file: "scripts/check-renderer-bundle.mjs", from: "(?<![\\w$])(?<!\\.\\s*)eval\\s*\\(", to: "(?<![\\w$])eval\\s*\\(", tests: W_MONACO_BUNDLESCAN },
  { name: "w-monaco untrusted: a trusted hover is written", file: "src/renderer/editor/CodeEditor.tsx", from: "const NO_ZONES: readonly ZoneSpec[] = [];", to: "const NO_ZONES: readonly ZoneSpec[] = [];\nconst TRUSTED = { isTrusted: true };", tests: W_MONACO_UNTRUSTEDTEXT },
  { name: "w-monaco untrusted: markup is written from text", file: "src/renderer/editor/DiffView.tsx", from: "const NO_ZONES: readonly ZoneSpec[] = [];", to: "const NO_ZONES: readonly ZoneSpec[] = [];\ndocument.body.innerHTML = '';", tests: W_MONACO_UNTRUSTEDTEXT },
```

### Coverage lines

The renderer editor folder is covered by unit tests with a stand-in for Monaco; `monacoModules.ts` and `monacoWorkers.ts` are the files that only run in a browser, and `monacoLoader.ts` has its default wiring (`defaultLoaderDeps`: the dynamic imports of the modules and of the worker files) that only a browser runs; `index.ts` and `types.ts` hold re-exports and types. Suggested for `vitest.config.ts`:

- excludes: `src/renderer/editor/monacoModules.ts`, `src/renderer/editor/monacoWorkers.ts`, `src/renderer/editor/index.ts`, `src/renderer/editor/types.ts`;
- a threshold line for `src/renderer/editor/**`: statements 95, branches 90, functions 90, lines 96 (the measured folder figures above are higher, with those files counted).

`package.json`: `"check:bundle": "node scripts/check-renderer-bundle.mjs"`, run after `pnpm build`.

## Open questions

1. Model cap. Refusing a new URI at the cap, with the message in the pane, instead of evicting: confirm, or say that a released model should stay until the cap needs the room (a pane that closes with an unsaved buffer would then get it back unless the owner states the text on reopening).
2. The diff editor's heap. About 0.2 MB per diff editor created and disposed, in Monaco 0.57.0 itself. Recommend retesting with the `@vscode/diff` build of 0.58.0 in the step that upgrades Monaco, and keeping `DiffView` mounted across files in the review pane (a pane that unmounts and mounts it at each file would pay the full cost).
3. The `zod` violation (finding 1): which answer the coordinator takes for i-editor's e2e.
4. Accelerators (finding 2): a rule for whoever wires menu accelerators, or removing `CmdOrCtrl+Z` from `layout_undo` before that.
5. The probe folder: keep under `docs/measurements`, or move under `scripts/` with a `package.json` entry.

## Not verified

- Real pointer and keyboard input, IME in a zone text area, paste and copy in a focused window, screen readers and the accessible diff viewer: the probes use synthetic events and `insertText` in hidden windows.
- A shown window, `electron-vite dev` over HTTP (workers from the dev server), a policy without `'unsafe-inline'` for styles, Monaco 0.58.0.
- A file of 20,000 lines through the components (P71 and P72 measured Monaco alone); very long lines, mixed line endings.
- The agreement of Monaco's diff with git's hunks (the record's risk); that is for w-review-ui and i-editor.
- Memory over hours.

## Cleanup

The scratch folder `/tmp/agide-editor-workers/w-monaco` (the probe build and results, logs of the container runs, the mutation runner and its results) could not be removed by the agent, since the removal was denied; the coordinator removes it. The container run folders were removed by the scripts.

## Fix step

Start: 2026-12-02T21:22:40Z
End: 2026-12-02T21:50:36Z

The findings of the independent review, each with a test that failed before the change (the failing run is recorded for the ones that needed a code change) and with the mutation entries above.

| Finding | Change | Test |
|---|---|---|
| Decorations vanish when `DiffView` moves to another pair of models and the pane passes the same arrays | both decoration effects of `DiffView` depend on the zone targets, which exist only while a pair is set and are new for each pair, and draw nothing without them | `fakeMonaco.setup.ts` drops the decorations of an editor at `setModel` and keeps none for an editor without a model, as Monaco does; the `DiffView` test with the same arrays for the next pair failed before |
| A key typed in a thread's text area reaches a React `onKeyDown` around the diff | the portal children sit in a wrapper (`agide-zone-keys`, `display: contents`) whose React `onKeyDown` stops the event when the target is text entry; React dispatches from the portal container and ends the native event there too, so the native listener on the zone node, which a mutation showed to be redundant, is removed | a React ancestor of `ViewZoneHost` sees no key from a text area and sees the key of a button |
| A change of `readOnly` alone is not constrained | no code change | `CodeEditor` tests that change `readOnly` alone (false, true, false) and `wordWrap` alone |
| An editor refused at the model cap never recovers | the registry has `onRelease` (told after a model is disposed) and `assertRoom` (checks the room for several URIs and takes nothing); `useSlotRetry` gives the effect that takes the models a number that changes when a slot frees, while the refusal is a cap refusal; `DiffView` checks room for both models before it takes one | `CodeEditor` and `DiffView` open once the slot is free (a pair needs room for both models); the slot is taken again before the retry; an editor that has its model does not listen; a creation failure that is not the cap is tried once |
| Old-side zones in inline mode | not changed, see the open items | none |
| No link opener | `monacoSetup.ts`: `refuseLinks` registers an opener that handles every URI and opens none, and `setupMonaco` (theme, keys, links) is the default setup of the loader | the opener answers true for `https:`, `javascript:`, `command:` and `file:` links; the default loader setup is `setupMonaco` |
| Indirect eval in the bundle scan | rules `eval-indirect` for `(0,eval)(...)` and for `globalThis`, `window` and `self` member calls; a spaced `. eval(` is a member call and no plain `eval-call` | `bundleScan.test.ts` |
| Grep test for `isTrusted: true` and markup writes under `renderer/editor` | `untrustedText.test.ts` | the test, and the two mutation entries for it |
| The probe sources are outside the row | the coordinator decides; the scenario `reviewFixes` was added to the probe in place | none |
| Counts in prose | the number words are gone from the findings, differences and verification text | none |

A defect that the retry would have had: releasing a model fires `onRelease`, so a view that took its first model and then failed on the second released the first, which woke every waiting view, which took and released again without end. `assertRoom` removes the partial take for the cap, and only a cap refusal waits for a slot. A mutation that lets an editor that holds its model listen produces that loop (the run does not end), so it is not among the entries; the entry for a refused editor that does not listen is.

### Real Monaco

The scenario `reviewFixes` of the probe (hidden Electron window, `AGIDE_HIDDEN=1`, the CSP of the app page, a user data folder of its own that the script removes) runs the real components. The same build was run on a copy of the sources with these fixes taken out (decoration dependencies, React key stop, retry).

| Check | Fixed | Without the fixes |
|---|---|---|
| Decorations in the models of the diff editor, first pair, then pair 1, then pair 2, same arrays (old side, new side) | 1 and 1 each time | 1 and 1, then 0 and 0, then 0 and 0 |
| Same diff editor object across the swaps | yes | yes |
| Keys seen by a React `onKeyDown` around the diff: `j` and Backspace from a text area in a zone, `j` from the button | none, then `j` from the button | `j` and Backspace from the text area, then `j` from the button |
| `editor.registerLinkOpener` | a function in Monaco 0.57.0 | the same |
| 21 `CodeEditor`s at a cap of 20, then the first one unmounts | 20 models and one alert, then 20 models, no alert, 20 editors | 20 models and one alert, then 19 models, the alert stays, 19 editors |
| Models left after all unmount | none | none |

DOM marks in the gutter (`.agide-deco-*`) read 0 in both runs, also for the first pair: a hidden window paints no lines for them, so the decoration counts come from the models.

### Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run src/renderer/editor` on the host | 19 files, 162 tests: pass |
| `docker-suite.sh src/renderer/editor` | 19 files, 162 tests: pass |
| `docker-suite.sh` (whole suite) | 7 files and 12 tests fail, the known ones (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`); none of this row |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build` (host), then `node scripts/check-renderer-bundle.mjs` | build pass; scan ok on `out/renderer` (94 files, 7,028 KB) with the new eval rules |
| `docker-mutate.sh` for the entries added above | all killed; a mutation that lets an editor with its model listen for free slots made the run loop without end, and is not an entry |
| `docker-mutate.sh` for the earlier entries whose files changed (`models.ts`, `ViewZoneHost.tsx`, `DiffView.tsx`, `CodeEditor.tsx`, `monacoLoader.ts`, `check-renderer-bundle.mjs`) | all killed; the entry for the native key listener on the zone node survived, because the React stop ends the native event too, and the listener and its two entries were removed |
| the from texts of every entry against the files | each occurs once |
| `docs/parity.md` | unchanged |

### Open items

Items 1 and 2 belong to other rows and are left as they are; items 3 and 4 need a decision.

1. The `script-src` violation for `eval` at the start of the page (finding 1 above). The fixed build again logs a single violation, with and without an editor: `baseline` (theme store only, no Monaco) and the editor scenarios each show the one violation at the same place of the page script. It comes from zod 4 in the theme store.
2. The heap that a Monaco 0.57.0 diff editor keeps for each create and dispose, measured again on the fixed code over 120 cycles (heap after garbage collection at each quarter, MB): Monaco alone with a diff editor and two models 25.8, 31.5, 37.0, 42.6; the components (a `CodeEditor` and a `DiffView` with zones, mounted and unmounted) 27.6, 33.9, 39.9, 45.9 with 25 DOM nodes at each reading and no model or editor left. That is about 0.2 MB for each cycle in Monaco itself.
3. Inline mode and old-side zones. In inline mode (`renderSideBySide` false) a zone with side `original` goes to the original editor, which Monaco reduces to a gutter (measured in a 900 px host: 39 px for the original editor and 831 px for the modified one; the zone's content box is 436 px wide inside the original editor), so an old-side thread is drawn in a box that cannot show it. Placing it needs the line changes of the finished diff (`onDidUpdateDiff`) to find the line of the modified editor after which Monaco draws the removed block, and `ZoneSpec` (a contract file) does not say it. Rule today: with side-by-side off, a pane must put old-side threads on the modified side or switch the view to side by side for them. For w-review-ui and the coordinator to decide.
4. The probe folder and the scenario `reviewFixes` stay in `docs/measurements/w-monaco-probe` until the coordinator decides where they live.
