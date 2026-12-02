// Scenarios of the w-monaco editor probe. They mount the real components of renderer/editor in the page that the build
// of build.mjs serves under the app's Content-Security-Policy, and write a plain result object to window.__probe.
import { createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { CodeEditor, DiffView } from '../src/renderer/editor/index';
import { loadMonaco } from '../src/renderer/editor/monacoLoader';
import { createThemeStore } from '../src/renderer/theme/themeStore';
import { installThemeStore, themeSnapshot } from '../src/renderer/theme/themeContext';
import { buildMonacoTheme, createTokenReader } from '../src/renderer/editor/themeBridge';
import { MONACO_COLOUR_SOURCES, themeTokens } from '../src/renderer/editor/theme';
import { EDITOR_LANGUAGES } from '../src/core/editor/languages';
import { DEFAULT_EDITOR_SETTINGS } from '../src/core/editor/settings';
import { DEFAULT_APPEARANCE } from '../src/core/theme/appearance';
import type { AppearanceMessage } from '../src/core/theme/appearance';
import type { ZoneSpec } from '../src/renderer/editor/types';
import { TS_SAMPLE, mutate } from './samples';
import { MONACO_KEYS_ALWAYS, MONACO_KEYS_CONTEXT, MONACO_KEYS_WRITABLE } from '../src/renderer/editor/monacoDefaultKeys';

type Json = Record<string, unknown>;
const violations: Json[] = [];
document.addEventListener('securitypolicyviolation', (event) => violations.push({ directive: event.violatedDirective, blocked: event.blockedURI, file: event.sourceFile.split('/').slice(-2).join('/'), line: event.lineNumber, column: event.columnNumber, sample: event.sample.slice(0, 80) }));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const frames = (count = 2) => new Promise<void>((resolve) => { const step = (left: number): void => (left === 0 ? resolve() : void requestAnimationFrame(() => step(left - 1))); step(count); });
const round = (value: number) => Math.round(value * 10) / 10;
const heapMb = (): number | null => {
  const collect = (globalThis as { gc?: () => void }).gc;
  collect?.();
  collect?.();
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? round(memory.usedJSHeapSize / 1048576) : null;
};
async function until(condition: () => boolean, ms = 5000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!condition() && performance.now() < end) await sleep(20);
  return condition();
}

// A theme store the probe drives: the appearance api answers with the latest message and pushes changes to the store.
const listeners = new Set<(message: AppearanceMessage) => void>();
let current: AppearanceMessage = { state: DEFAULT_APPEARANCE, themeId: 'system' };
const appearanceApi = { get: async () => current, subscribe: (listener: (message: AppearanceMessage) => void) => { listeners.add(listener); return () => void listeners.delete(listener); } };
const setAppearance = async (message: AppearanceMessage): Promise<void> => { current = message; listeners.forEach((listener) => listener(message)); await frames(3); };
(window as unknown as { __agideApi: unknown }).__agideApi = {
  invoke: async (id: string) => (id === 'editor_settings' ? { ok: true, value: { editor: { ...DEFAULT_EDITOR_SETTINGS, maxModels: 20 }, review: {} } } : { ok: false, error: { code: 'not_found', message: id } }),
};

function host(width = 1000, height = 700): HTMLElement {
  const element = document.createElement('div');
  element.style.cssText = `width:${width}px;height:${height}px;position:relative`;
  document.body.append(element);
  return element;
}

function mount(element: HTMLElement, node: ReactNode): Root {
  const root = createRoot(element);
  flushSync(() => root.render(node));
  return root;
}

function ThreadBox({ rows }: { rows: number }) {
  const [text, setText] = useState('');
  return createElement('div', { className: 'probe-thread', style: { padding: 4 } },
    createElement('textarea', { className: 'probe-input', rows, value: text, onChange: (event: { target: { value: string } }) => setText(event.target.value), style: { width: 300, display: 'block' } }),
    createElement('button', { className: 'probe-button', type: 'button' }, 'Reply'));
}

const click = (target: HTMLElement) => {
  const box = target.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, clientX: box.left + 5, clientY: box.top + 5, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  const down = new PointerEvent('pointerdown', init);
  const mouse = new MouseEvent('mousedown', init);
  target.dispatchEvent(down);
  target.dispatchEvent(mouse);
  if (!down.defaultPrevented && !mouse.defaultPrevented) target.focus();
  target.dispatchEvent(new PointerEvent('pointerup', init));
  target.dispatchEvent(new MouseEvent('mouseup', init));
  target.dispatchEvent(new MouseEvent('click', init));
  return { prevented: down.defaultPrevented || mouse.defaultPrevented };
};
const KEY_CODES: Record<string, number> = { j: 74, k: 75, n: 78, c: 67, m: 77, v: 86, u: 85, Backspace: 8, Delete: 46, z: 90, Enter: 13, Escape: 27, ArrowDown: 40, a: 65 };
const press = (target: HTMLElement, key: string, meta = false): boolean => {
  const event = new KeyboardEvent('keydown', { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: KEY_CODES[key], metaKey: meta, bubbles: true, cancelable: true } as KeyboardEventInit);
  target.dispatchEvent(event);
  return event.defaultPrevented;
};

type Monaco = Awaited<ReturnType<typeof loadMonaco>>;

async function bootstrap(): Promise<Monaco> {
  installThemeStore(await createThemeStore({ api: appearanceApi, document }));
  return loadMonaco();
}

async function cspWorkers(): Promise<Json> {
  const result: Json = {};
  const labels: string[] = [];
  const monaco = await bootstrap();
  const env = (globalThis as unknown as { MonacoEnvironment: { getWorker(id: string, label: string): Worker | Promise<Worker> } }).MonacoEnvironment;
  const original = env.getWorker;
  env.getWorker = (id, label) => { labels.push(label); return original(id, label); };
  result.languagesNotRegistered = EDITOR_LANGUAGES.filter((id) => !monaco.languages.getLanguages().some((language) => language.id === id));
  const first = host(900, 300);
  const second = host(900, 300);
  const third = host(900, 300);
  const roots = [
    mount(first, createElement(CodeEditor, { uri: 'agide-file:/probe/a.json', value: '{"a": 1, "b": [1, 2,]}', language: 'json', purpose: 'code', readOnly: false })),
    mount(second, createElement(CodeEditor, { uri: 'agide-file:/probe/a.ts', value: TS_SAMPLE, language: 'typescript', purpose: 'code', readOnly: false })),
    mount(third, createElement(DiffView, { original: { uri: 'agide-review:/c1/old/0', text: TS_SAMPLE, language: 'typescript' }, modified: { uri: 'agide-review:/c1/new/0', text: mutate(TS_SAMPLE, 12), language: 'typescript' }, renderSideBySide: true, collapseUnchanged: true, purpose: 'reviewing' })),
  ];
  result.diffComputed = await until(() => (monaco.editor.getDiffEditors()[0]?.getLineChanges() ?? []).length > 0, 8000);
  result.lineChanges = monaco.editor.getDiffEditors()[0]?.getLineChanges()?.length ?? 0;
  await until(() => labels.includes('json'), 8000);
  await sleep(300);
  result.workerLabelsAsked = [...new Set(labels)].sort();
  const typescriptLabel = await env.getWorker('probe', 'typescript');
  result.typescriptLabelGetsAWorker = typescriptLabel instanceof Worker;
  typescriptLabel.terminate();
  const readback = monaco.editor.getEditors().find((candidate) => candidate.getModel()?.uri.path.endsWith('a.ts'));
  const option = monaco.editor.EditorOption;
  result.optionsRead = readback === undefined ? null : {
    links: readback.getOption(option.links), contextmenu: readback.getOption(option.contextmenu), renderControlCharacters: readback.getOption(option.renderControlCharacters),
    quickSuggestions: readback.getOption(option.quickSuggestions), codeLens: readback.getOption(option.codeLens), minimap: readback.getOption(option.minimap).enabled,
    stickyScroll: readback.getOption(option.stickyScroll).enabled, readOnly: readback.getOption(option.readOnly), fixedOverflowWidgets: readback.getOption(option.fixedOverflowWidgets),
    unicodeHighlight: readback.getOption(option.unicodeHighlight), fontFamily: readback.getOption(option.fontFamily).slice(0, 40), fontSize: readback.getOption(option.fontSize), lineHeight: readback.getOption(option.lineHeight),
  };
  const trojan = host(900, 200);
  const trojanRoot = mount(trojan, createElement(CodeEditor, { uri: 'agide-file:/probe/trojan.ts', value: 'const access = "user"; // \u202e }if(isAdmin){ \u2066\nconst \u0430dmin = 1; // Cyrillic a\nconst zero\u200bwidth = 2;', language: 'typescript', purpose: 'code', readOnly: true }));
  await until(() => trojan.querySelector('.view-line') !== null, 8000);
  await sleep(500);
  result.trojanSource = { unicodeHighlightMarks: trojan.querySelectorAll('.unicode-highlight').length, controlCharacterMarks: trojan.querySelectorAll('.mtkz, .mtk_control, [class*="control"]').length };
  trojanRoot.unmount();
  result.viewLines = { json: first.querySelectorAll('.view-line').length, typescript: second.querySelectorAll('.view-line').length };
  result.tokenColours = new Set([...second.querySelectorAll('.view-line span span')].map((span) => getComputedStyle(span).color)).size;
  result.jsonMarkers = monaco.editor.getModelMarkers({ resource: monaco.Uri.parse('agide-file:/probe/a.json') }).length;
  result.csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content');
  for (const root of roots) root.unmount();
  await frames(2);
  result.modelsLeft = monaco.editor.getModels().length;
  result.cspViolations = violations;
  return result;
}

async function zones(): Promise<Json> {
  const result: Json = {};
  const monaco = await bootstrap();
  const hostElement = host(1000, 600);
  const base = TS_SAMPLE;
  const modifiedText = mutate(base, 12);
  const keyHits = { j: 0, k: 0 };
  const diffZones = (afterLine: number, rows: number): ZoneSpec[] => [{ id: 't1', afterLine, side: 'modified', heightHint: 60, children: createElement(ThreadBox, { rows }) }];
  const render = (afterLine: number, rows: number, sideBySide = true) =>
    createElement(DiffView, { original: { uri: 'agide-review:/c1/old/0', text: base, language: 'typescript' }, modified: { uri: 'agide-review:/c1/new/0', text: modifiedText, language: 'typescript' }, renderSideBySide: sideBySide, collapseUnchanged: false, purpose: 'reviewing', zones: diffZones(afterLine, rows) });
  const root = mount(hostElement, render(40, 2));
  await until(() => monaco.editor.getDiffEditors().length === 1 && hostElement.querySelector('.probe-thread') !== null, 8000);
  const diff = monaco.editor.getDiffEditors()[0]!;
  await until(() => (diff.getLineChanges() ?? []).length > 0, 8000);
  const modified = diff.getModifiedEditor();
  modified.addCommand(monaco.KeyCode.KeyJ, () => { keyHits.j += 1; });
  modified.addCommand(monaco.KeyCode.KeyK, () => { keyHits.k += 1; });
  await frames(3);
  const thread = () => hostElement.querySelector<HTMLElement>('.probe-thread')!;
  const input = () => hostElement.querySelector<HTMLTextAreaElement>('.probe-input')!;
  const zoneNode = () => hostElement.querySelector<HTMLElement>('.agide-zone')!;
  const lineTop = (line: number) => modified.getDomNode()!.getBoundingClientRect().top + modified.getTopForLineNumber(line) - modified.getScrollTop();
  result.zoneConnected = thread().isConnected;
  result.zoneHasContentWrapper = zoneNode().querySelector('.agide-zone-content') !== null;
  const identity = input();
  result.initialHeights = { zoneNode: round(zoneNode().getBoundingClientRect().height), content: round(thread().getBoundingClientRect().height) };

  // Focus: click into the text area, then scroll, resize and switch to inline.
  modified.revealLineInCenter(40);
  await frames(3);
  result.click = { ...click(input()), activeIsInput: document.activeElement === input(), editorHasTextFocus: modified.hasTextFocus() };
  modified.setScrollTop(modified.getScrollTop() + 120);
  await frames(3);
  result.afterScroll = { activeIsInput: document.activeElement === input(), connected: thread().isConnected };
  hostElement.style.width = '700px';
  hostElement.style.height = '450px';
  await sleep(300);
  await frames(3);
  result.afterResize = { activeIsInput: document.activeElement === input(), connected: thread().isConnected, originalWidth: diff.getOriginalEditor().getLayoutInfo().width, modifiedWidth: modified.getLayoutInfo().width };
  hostElement.style.width = '1000px';
  hostElement.style.height = '600px';
  await sleep(300);
  flushSync(() => root.render(render(40, 2, false)));
  await frames(4);
  result.afterInline = { activeIsInput: document.activeElement === input(), connected: thread().isConnected, sameElement: input() === identity };

  // Keys typed into the text area stay there.
  input().focus();
  const before = modified.getModel()!.getValue();
  const defaultPrevented: Record<string, boolean> = {};
  for (const key of ['j', 'k', 'Backspace', 'Delete', 'ArrowDown', 'Enter', 'Escape']) defaultPrevented[key] = press(input(), key);
  defaultPrevented['meta+z'] = press(input(), 'z', true);
  await frames(2);
  result.keysFromTextArea = { bindingHits: { ...keyHits }, modelUnchanged: modified.getModel()!.getValue() === before, activeIsInput: document.activeElement === input(), defaultPrevented };
  keyHits.j = 0;
  keyHits.k = 0;
  // A key from a button in the zone is not text entry, so the editor's bindings see it.
  const button = hostElement.querySelector<HTMLElement>('.probe-button')!;
  button.focus();
  press(button, 'j');
  press(button, 'k');
  result.keysFromButton = { bindingHits: { ...keyHits } };
  // A typed character reaches the field and not the model.
  input().focus();
  (window as unknown as { __probe: { request: unknown } }).__probe.request = { kind: 'insert-text', text: 'hi' };
  await new Promise<void>((resolve) => { (window as unknown as { __probeTyped: () => void }).__probeTyped = resolve; });
  await frames(2);
  result.typing = { value: input().value, modelUnchanged: modified.getModel()!.getValue() === before, activeIsInput: document.activeElement === input() };

  // Height follows content: the text area grows from two to eight rows.
  const zoneBefore = zoneNode().getBoundingClientRect().height;
  const nextLineBefore = lineTop(41);
  flushSync(() => root.render(render(40, 8, false)));
  await sleep(300);
  await frames(3);
  result.growth = { zoneNodeStyleHeight: zoneNode().style.height, zoneNodeBefore: round(zoneBefore), zoneNodeAfter: round(zoneNode().getBoundingClientRect().height), contentHeight: round(thread().getBoundingClientRect().height), nextLineMovedPx: round(lineTop(41) - nextLineBefore), sameElement: input() === identity };
  // Moving the zone to another line keeps the element and the focus.
  input().focus();
  flushSync(() => root.render(render(60, 8, false)));
  await sleep(200);
  await frames(3);
  result.moved = { sameElement: input() === identity, activeIsInput: document.activeElement === input(), zoneUnderLine60: Math.abs(lineTop(60) + modified.getOption(monaco.editor.EditorOption.lineHeight) - zoneNode().getBoundingClientRect().top) < 3 };
  // The zone goes when it leaves the list.
  flushSync(() => root.render(createElement(DiffView, { original: { uri: 'agide-review:/c1/old/0', text: base, language: 'typescript' }, modified: { uri: 'agide-review:/c1/new/0', text: modifiedText, language: 'typescript' }, renderSideBySide: false, collapseUnchanged: false, purpose: 'reviewing', zones: [] })));
  await frames(3);
  result.removed = { zones: hostElement.querySelectorAll('.agide-zone').length };
  root.unmount();
  await frames(2);

  // A writable editor: Backspace, Delete and Cmd+Z typed in the zone do not edit the model.
  const second = host(900, 400);
  keyHits.j = 0;
  const textRoot = mount(second, createElement(CodeEditor, { uri: 'agide-file:/probe/w.ts', value: base, language: 'typescript', purpose: 'code', readOnly: false, zones: [{ id: 'z', afterLine: 5, heightHint: 60, children: createElement(ThreadBox, { rows: 2 }) }] }));
  await until(() => second.querySelector('.probe-input') !== null && monaco.editor.getEditors().length === 1, 8000);
  const editor = monaco.editor.getEditors()[0]!;
  editor.addCommand(monaco.KeyCode.KeyJ, () => { keyHits.j += 1; });
  await frames(3);
  const field = second.querySelector<HTMLTextAreaElement>('.probe-input')!;
  field.focus();
  const text = editor.getModel()!.getValue();
  for (const key of ['Backspace', 'Delete', 'j']) press(field, key);
  press(field, 'z', true);
  await frames(2);
  result.writable = { modelUnchanged: editor.getModel()!.getValue() === text, jHits: keyHits.j, activeIsInput: document.activeElement === field };
  textRoot.unmount();
  await frames(2);
  result.cspViolations = violations;
  result.modelsLeft = monaco.editor.getModels().length;
  return result;
}

async function theme(): Promise<Json> {
  const result: Json = {};
  await bootstrap();
  const element = host(800, 300);
  const root = mount(element, createElement(CodeEditor, { uri: 'agide-file:/probe/t.ts', value: TS_SAMPLE.split('\n').slice(0, 40).join('\n'), language: 'typescript', purpose: 'code', readOnly: false }));
  await until(() => element.querySelector('.monaco-editor-background') !== null, 8000);
  await frames(3);
  const reader = createTokenReader(document);
  const backgroundOf = () => getComputedStyle(element.querySelector('.monaco-editor-background')!).backgroundColor;
  const asDrawn = (token: string) => { const probe = document.createElement('span'); probe.style.color = `var(--agide-${token.replaceAll('.', '-')})`; document.body.append(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; };
  const sample = (token: string) => reader.read(token);
  result.rawReads = { 'surface.content': sample('surface.content'), selection: sample('selection'), 'surface.hover': sample('surface.hover'), 'scrollbar.thumb': sample('scrollbar.thumb'), 'accent.text': sample('accent.text') };
  const light = buildMonacoTheme('light', reader.read);
  result.light = { colours: Object.keys(light.colors).length, tableSize: Object.keys(MONACO_COLOUR_SOURCES).length, missing: Object.keys(MONACO_COLOUR_SOURCES).filter((name) => !(name in light.colors)), tokensInTable: themeTokens().length, base: light.base, insertedText: light.colors['diffEditor.insertedTextBackground'], insertedLine: light.colors['diffEditor.insertedLineBackground'], successFg: sample('success.fg') };
  result.lightBackground = { editor: backgroundOf(), token: asDrawn('surface.content'), themeId: themeSnapshot().resolved.id, scheme: themeSnapshot().resolved.scheme };
  await setAppearance({ state: { ...DEFAULT_APPEARANCE, dark: true }, themeId: 'system' });
  await frames(3);
  const dark = buildMonacoTheme('dark', reader.read);
  result.darkBackground = { editor: backgroundOf(), token: asDrawn('surface.content'), scheme: themeSnapshot().resolved.scheme, base: dark.base, missing: Object.keys(MONACO_COLOUR_SOURCES).filter((name) => !(name in dark.colors)) };
  await setAppearance({ state: { ...DEFAULT_APPEARANCE, dark: true, accent: '#ff3b30' as never }, themeId: 'system' });
  await frames(3);
  const accent = buildMonacoTheme('dark', reader.read);
  result.sameIdRedefine = { cursorBefore: dark.colors['editorCursor.foreground'], cursorAfter: accent.colors['editorCursor.foreground'], tokenAfter: sample('accent.text'), themeId: themeSnapshot().resolved.id };
  await setAppearance({ state: { ...DEFAULT_APPEARANCE, dark: false }, themeId: 'system' });
  await frames(3);
  const cursor = element.querySelector('.cursors-layer .cursor');
  result.cursorElement = cursor === null ? null : getComputedStyle(cursor).backgroundColor;
  result.backAgain = { editor: backgroundOf(), token: asDrawn('surface.content') };
  await setAppearance({ state: { ...DEFAULT_APPEARANCE, dark: false, highContrast: true }, themeId: 'system' });
  result.highContrast = { contrast: themeSnapshot().resolved.contrast, editor: backgroundOf(), token: asDrawn('surface.content'), borderStrong: sample('border.strong') };
  reader.dispose();
  root.unmount();
  await frames(2);
  result.cspViolations = violations;
  return result;
}

async function leaks(options: string[] = []): Promise<Json> {
  const cycles = Number(options[0] ?? 40);
  const fixed = options[1] === 'fixed';
  const zonesOn = options[2] !== 'nozones';
  const monaco = await bootstrap();
  const heaps: (number | null)[] = [];
  const nodes: number[] = [];
  const before = heapMb();
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const a = host(800, 300);
    const b = host(800, 300);
    const rootA = mount(a, createElement(CodeEditor, { uri: `agide-file:/probe/c${cycle % 10}.ts`, value: TS_SAMPLE, language: 'typescript', purpose: 'code', readOnly: false, zones: zonesOn ? [{ id: 'z', afterLine: 3, heightHint: 40, children: createElement(ThreadBox, { rows: 2 }) }] : [] }));
    const rootB = mount(b, createElement(DiffView, { original: { uri: `agide-review:/c${fixed ? 0 : cycle}/old/0`, text: TS_SAMPLE, language: 'typescript' }, modified: { uri: `agide-review:/c${fixed ? 0 : cycle}/new/0`, text: mutate(TS_SAMPLE, 8), language: 'typescript' }, renderSideBySide: true, collapseUnchanged: true, purpose: 'reviewing', zones: zonesOn ? [{ id: 'h', afterLine: 4, heightHint: 30, children: createElement(ThreadBox, { rows: 1 }) }] : [] }));
    await until(() => monaco.editor.getDiffEditors().length === 1 && (monaco.editor.getDiffEditors()[0]?.getLineChanges() ?? []).length > 0, 8000);
    await frames(2);
    rootA.unmount();
    rootB.unmount();
    a.remove();
    b.remove();
    await frames(2);
    if (cycle % Math.max(1, Math.floor(cycles / 4)) === Math.max(1, Math.floor(cycles / 4)) - 1) { await sleep(100); heaps.push(heapMb()); nodes.push(document.getElementsByTagName('*').length); }
  }
  await frames(2);
  return { heapBeforeMb: before, heapsAtQuarters: heaps, domNodesAtQuarters: nodes, modelsLeft: monaco.editor.getModels().length, editorsLeft: monaco.editor.getEditors().length, diffEditorsLeft: monaco.editor.getDiffEditors().length, cspViolations: violations };
}

async function diffSwitch(options: string[] = []): Promise<Json> {
  const result: Json = {};
  const monaco = await bootstrap();
  const element = host(900, 400);
  const render = (index: number, afterLine: number, zoneId = 'z') =>
    createElement(DiffView, { original: { uri: `agide-review:/s${index}/old/0`, text: TS_SAMPLE, language: 'typescript' }, modified: { uri: `agide-review:/s${index}/new/0`, text: mutate(TS_SAMPLE, 8), language: 'typescript' }, renderSideBySide: true, collapseUnchanged: false, purpose: 'reviewing', zones: [{ id: zoneId, afterLine, heightHint: 40, children: createElement(ThreadBox, { rows: 2 }) }] });
  const root = mount(element, render(0, 5));
  await until(() => monaco.editor.getDiffEditors().length === 1 && element.querySelector('.probe-thread') !== null, 8000);
  await until(() => (monaco.editor.getDiffEditors()[0]?.getLineChanges() ?? []).length > 0, 8000);
  await frames(3);
  const diffEditor = monaco.editor.getDiffEditors()[0]!;
  const zoneState = () => { const node = element.querySelector<HTMLElement>('.agide-zone'); return node === null ? null : { connected: node.isConnected, inEditorDom: diffEditor.getModifiedEditor().getDomNode()?.contains(node) ?? false, height: Math.round(node.getBoundingClientRect().height) }; };
  result.beforeSwitch = zoneState();
  flushSync(() => root.render(render(1, 5)));
  await until(() => (diffEditor.getModel()?.modified.uri.path ?? '').includes('/s1/'), 4000);
  await frames(4);
  result.afterSwitchSameZoneId = { ...zoneState(), sameDiffEditor: monaco.editor.getDiffEditors()[0] === diffEditor, models: monaco.editor.getModels().length };
  flushSync(() => root.render(render(2, 8, 'other')));
  await frames(4);
  result.afterSwitchOtherZoneId = zoneState();
  const cycles = Number(options[0] ?? 0);
  const heaps: (number | null)[] = [];
  for (let cycle = 3; cycle < 3 + cycles; cycle += 1) {
    flushSync(() => root.render(render(cycle, 5)));
    await until(() => (monaco.editor.getDiffEditors()[0]?.getModel()?.modified.uri.path ?? '').includes(`/s${cycle}/`), 4000);
    await until(() => (diffEditor.getLineChanges() ?? []).length > 0, 8000);
    await frames(2);
    if (cycle % Math.max(1, Math.floor(cycles / 4)) === 0) { await sleep(100); heaps.push(heapMb()); }
  }
  result.heapsWhileSwitching = heaps;
  result.modelsAtEnd = monaco.editor.getModels().length;
  root.unmount();
  await frames(2);
  result.modelsAfterUnmount = monaco.editor.getModels().length;
  result.diffEditorsAfterUnmount = monaco.editor.getDiffEditors().length;
  return result;
}

async function leaksSwap(options: string[] = []): Promise<Json> {
  const cycles = Number(options[0] ?? 40);
  const monaco = await bootstrap();
  const heaps: (number | null)[] = [];
  const quarter = Math.max(1, Math.floor(cycles / 4));
  const b = host(800, 300);
  const diff = monaco.editor.createDiffEditor(b, { automaticLayout: true, readOnly: true, renderSideBySide: true, hideUnchangedRegions: { enabled: true } });
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const original = monaco.editor.createModel(TS_SAMPLE, 'typescript', monaco.Uri.parse(`agide-review:/s${cycle}/old/0`));
    const modified = monaco.editor.createModel(mutate(TS_SAMPLE, 8), 'typescript', monaco.Uri.parse(`agide-review:/s${cycle}/new/0`));
    const previous = diff.getModel();
    diff.setModel({ original, modified });
    await until(() => (diff.getLineChanges() ?? []).length > 0, 8000);
    await frames(2);
    previous?.original.dispose();
    previous?.modified.dispose();
    if (cycle % quarter === quarter - 1) { await sleep(100); heaps.push(heapMb()); }
  }
  diff.dispose();
  return { note: 'one diff editor, new models set in turn', heapsAtQuarters: heaps };
}

async function leaksPlain(options: string[] = []): Promise<Json> {
  const cycles = Number(options[0] ?? 40);
  const part = options[1] ?? 'both';
  const monaco = await bootstrap();
  const heaps: (number | null)[] = [];
  const quarter = Math.max(1, Math.floor(cycles / 4));
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const disposables: (() => void)[] = [];
    if (part === 'both' || part === 'editor') {
      const a = host(800, 300);
      const model = monaco.editor.createModel(TS_SAMPLE, 'typescript', monaco.Uri.parse(`agide-file:/probe/p${cycle % 10}.ts`));
      const editor = monaco.editor.create(a, { model, automaticLayout: true });
      await frames(2);
      disposables.push(() => { editor.dispose(); model.dispose(); a.remove(); });
    }
    if (part === 'both' || part === 'diff' || part === 'diffnohide' || part === 'diffinline') {
      const b = host(800, 300);
      const original = monaco.editor.createModel(TS_SAMPLE, 'typescript', monaco.Uri.parse(`agide-review:/p${cycle}/old/0`));
      const modified = monaco.editor.createModel(mutate(TS_SAMPLE, 8), 'typescript', monaco.Uri.parse(`agide-review:/p${cycle}/new/0`));
      const diff = monaco.editor.createDiffEditor(b, { automaticLayout: true, readOnly: true, renderSideBySide: part !== 'diffinline', hideUnchangedRegions: { enabled: part !== 'diffnohide' } });
      diff.setModel({ original, modified });
      await until(() => (diff.getLineChanges() ?? []).length > 0, 8000);
      await frames(2);
      disposables.push(() => { diff.dispose(); original.dispose(); modified.dispose(); b.remove(); });
    }
    for (const dispose of disposables) dispose();
    await frames(2);
    if (cycle % quarter === quarter - 1) { await sleep(100); heaps.push(heapMb()); }
  }
  return { note: `Monaco only (${part}), no React and no components of the app`, heapsAtQuarters: heaps, modelsLeft: monaco.editor.getModels().length };
}

interface BindingItem { command: string | null; when?: { serialize(): string } | null; isDefault: boolean; resolvedKeybinding?: { getLabel(): string | null; getElectronAccelerator(): string | null } }

async function keys(): Promise<Json> {
  const result: Json = {};
  const monaco = await bootstrap();
  const element = host(900, 300);
  const root = mount(element, createElement(CodeEditor, { uri: 'agide-file:/probe/k.ts', value: TS_SAMPLE, language: 'typescript', purpose: 'code', readOnly: false }));
  await until(() => monaco.editor.getEditors().length === 1, 8000);
  await frames(3);
  const editor = monaco.editor.getEditors()[0] as unknown as { _standaloneKeybindingService: { getKeybindings(): BindingItem[] } };
  const bindings = editor._standaloneKeybindingService.getKeybindings();
  result.bindingCount = bindings.length;
  void bindings.filter((item) => item.resolvedKeybinding).map((item) => ({ key: item.resolvedKeybinding?.getElectronAccelerator() ?? item.resolvedKeybinding?.getLabel(), command: item.command, when: item.when?.serialize() ?? null, isDefault: item.isDefault }));
  // The snapshot table against the live service: classify each default chord as the table's generator did.
  const live = new Map<string, (string | null)[]>();
  for (const item of bindings) {
    if (!item.isDefault || item.resolvedKeybinding === undefined || item.command === null) continue;
    let key = item.resolvedKeybinding.getElectronAccelerator() ?? item.resolvedKeybinding.getLabel() ?? '';
    if (key.includes(' ')) { if (key.startsWith('⌘K')) live.set('Cmd+K', [...(live.get('Cmd+K') ?? []), 'prefix']); continue; }
    if (key.startsWith('⌘')) continue;
    live.set(key, [...(live.get(key) ?? []), item.when?.serialize() ?? null]);
  }
  const classify = (whens: (string | null)[]): string => (whens.some((when) => when === null || when === 'None' || when === '') ? 'always' : whens.every((when) => (when ?? '').includes('!editorReadonly')) ? 'writable' : 'context');
  const expected: Record<string, readonly string[]> = { always: MONACO_KEYS_ALWAYS, writable: MONACO_KEYS_WRITABLE, context: MONACO_KEYS_CONTEXT };
  const mismatches: string[] = [];
  for (const [chord, whens] of live) { const kind = classify(whens); if (!expected[kind]!.includes(chord)) mismatches.push(`${chord}: live ${kind}`); }
  for (const [kind, chords] of Object.entries(expected)) for (const chord of chords) { if (!live.has(chord) || classify(live.get(chord)!) !== kind) mismatches.push(`${chord}: table ${kind}`); }
  result.snapshotMismatches = mismatches;
  result.f1 = bindings.filter((item) => item.resolvedKeybinding?.getLabel() === 'F1').map((item) => ({ command: item.command, isDefault: item.isDefault }));
  const text = monaco.editor.getEditors()[0]!;
  const model = text.getModel()!;
  const prevented: Record<string, boolean> = {};
  const before = model.getValue();
  text.focus();
  await frames(2);
  const area = document.activeElement as HTMLElement;
  result.focusedElement = `${area.tagName.toLowerCase()}.${area.className}`;
  for (const key of ['j', 'k', 'n', 'c', 'm', 'v', 'u']) prevented[key] = press(area, key);
  result.reviewLettersPrevented = prevented;
  result.modelUnchangedByLetters = model.getValue() === before;
  result.quickInputWidgets = document.querySelectorAll('.quick-input-widget').length;
  root.unmount();
  return result;
}

async function baseline(): Promise<Json> {
  installThemeStore(await createThemeStore({ api: appearanceApi, document }));
  await frames(3);
  const loaded = performance.getEntriesByType('resource').map((entry) => entry.name.split('/').slice(-1)[0] ?? '');
  return { note: 'the theme store only, no Monaco', resourcesLoaded: loaded, monacoChunkLoaded: loaded.some((name) => name.startsWith('editor.api') || name.startsWith('monacoModules')), cspViolations: violations };
}

// The fixes of the review of w-monaco: decorations after a swap of the pair of models, a key typed in a zone against a React
// handler around the diff, the link opener, and an editor that the model cap refused.
async function reviewFixes(): Promise<Json> {
  const result: Json = {};
  const monaco = await bootstrap();
  const element = host(900, 400);
  const wrapperHits: string[] = [];
  const originalDecorations = [{ id: 'o', kind: 'finding-danger' as const, startLine: 2, endLine: 3 }];
  const modifiedDecorations = [{ id: 'h', kind: 'hunk-unseen' as const, startLine: 2, endLine: 4 }];
  const zones: ZoneSpec[] = [{ id: 'z', afterLine: 5, heightHint: 40, children: createElement(ThreadBox, { rows: 2 }) }];
  const render = (index: number) =>
    createElement('div', { className: 'probe-wrapper', onKeyDown: (event: { key: string; target: EventTarget }) => void wrapperHits.push(`${event.key}:${(event.target as HTMLElement).tagName}`) },
      createElement(DiffView, { original: { uri: `agide-review:/r${index}/old/0`, text: TS_SAMPLE, language: 'typescript' }, modified: { uri: `agide-review:/r${index}/new/0`, text: mutate(TS_SAMPLE, 8), language: 'typescript' }, renderSideBySide: true, collapseUnchanged: false, purpose: 'reviewing', zones, originalDecorations, modifiedDecorations }));
  const root = mount(element, render(0));
  await until(() => monaco.editor.getDiffEditors().length === 1 && element.querySelector('.probe-thread') !== null, 8000);
  await until(() => (monaco.editor.getDiffEditors()[0]?.getLineChanges() ?? []).length > 0, 8000);
  await frames(3);
  const diffEditor = monaco.editor.getDiffEditors()[0]!;
  const marks = () => {
    const count = (side: 'getOriginalEditor' | 'getModifiedEditor', name: string) => diffEditor[side]().getModel()?.getAllDecorations().filter((entry) => (entry.options.linesDecorationsClassName ?? '').includes(name)).length ?? -1;
    return { originalModel: count('getOriginalEditor', 'agide-deco-finding-danger'), modifiedModel: count('getModifiedEditor', 'agide-deco-hunk-unseen'), modifiedDom: element.querySelectorAll('.agide-deco-hunk-unseen').length, originalDom: element.querySelectorAll('.agide-deco-finding-danger').length };
  };
  result.decorationsFirstPair = marks();
  for (const index of [1, 2]) {
    flushSync(() => root.render(render(index)));
    await until(() => (diffEditor.getModel()?.modified.uri.path ?? '').includes(`/r${index}/`), 4000);
    await frames(4);
    result[`decorationsPair${index}`] = { ...marks(), sameDiffEditor: monaco.editor.getDiffEditors()[0] === diffEditor };
  }
  // A key from the text area of a zone and from its button against the React handler around the diff.
  const field = element.querySelector<HTMLTextAreaElement>('.probe-input')!;
  const button = element.querySelector<HTMLButtonElement>('.probe-button')!;
  field.focus();
  press(field, 'j');
  press(field, 'Backspace');
  const afterField = [...wrapperHits];
  press(button, 'j');
  result.reactKeys = { fromTextAreaSeenAbove: afterField, fromButtonSeenAbove: wrapperHits.slice(afterField.length) };
  // Inline mode: the width of the two editors, and where a zone of the old side is drawn.
  flushSync(() => root.render(createElement(DiffView, { original: { uri: 'agide-review:/i/old/0', text: TS_SAMPLE, language: 'typescript' }, modified: { uri: 'agide-review:/i/new/0', text: mutate(TS_SAMPLE, 8), language: 'typescript' }, renderSideBySide: false, collapseUnchanged: false, purpose: 'reviewing', zones: [{ id: 'old', afterLine: 5, side: 'original', heightHint: 40, children: createElement(ThreadBox, { rows: 2 }) }] })));
  await until(() => element.querySelector('.probe-thread') !== null, 4000);
  await frames(4);
  await until(() => monaco.editor.getDiffEditors().length === 1, 4000);
  const inlineEditor = monaco.editor.getDiffEditors()[0]!;
  const inlineZone = element.querySelector<HTMLElement>('.agide-zone');
  result.inlineMode = { hostWidth: 900, originalEditorWidth: Math.round(inlineEditor.getOriginalEditor().getLayoutInfo().width), modifiedEditorWidth: Math.round(inlineEditor.getModifiedEditor().getLayoutInfo().width), zoneInOriginalEditorDom: inlineZone !== null && (inlineEditor.getOriginalEditor().getDomNode()?.contains(inlineZone) ?? false), zoneContentWidth: Math.round(element.querySelector<HTMLElement>('.agide-zone-content')?.getBoundingClientRect().width ?? -1) };
  root.unmount();
  await frames(2);

  result.linkOpener = { registerLinkOpenerIsAFunction: typeof monaco.editor.registerLinkOpener === 'function' };

  // 21 editors at a cap of 20: the last one is refused; when another one unmounts it opens.
  const hosts: HTMLElement[] = [];
  const roots: Root[] = [];
  for (let index = 0; index < 21; index += 1) {
    const cell = host(300, 80);
    hosts.push(cell);
    roots.push(mount(cell, createElement(CodeEditor, { uri: `agide-file:/probe/cap${index}.ts`, value: 'const a = 1;', language: 'typescript', purpose: 'code', readOnly: false })));
    await frames(1);
  }
  await until(() => monaco.editor.getModels().length >= 20, 8000);
  await sleep(300);
  const alerts = () => hosts.filter((cell) => cell.querySelector('[role="alert"]') !== null).length;
  const editorsIn = (cell: HTMLElement) => cell.querySelector('.monaco-editor') !== null;
  result.capBefore = { models: monaco.editor.getModels().length, alerts: alerts(), editors: hosts.filter(editorsIn).length };
  roots[0]!.unmount();
  hosts[0]!.remove();
  await until(() => alerts() === 0, 4000);
  await sleep(300);
  result.capAfterUnmount = { models: monaco.editor.getModels().length, alerts: alerts(), editors: hosts.slice(1).filter(editorsIn).length };
  for (const rootOf of roots.slice(1)) rootOf.unmount();
  await frames(2);
  result.modelsLeft = monaco.editor.getModels().length;
  result.cspViolations = violations;
  return result;
}

const SCENARIOS: Record<string, (options?: string[]) => Promise<Json>> = { baseline, diffSwitch, leaksSwap, leaksPlain, cspWorkers, zones, theme, leaks, keys, reviewFixes };

declare global { interface Window { __probe: { done: boolean; result?: unknown; request?: unknown } } }
window.__probe = { done: false };
const [name = 'cspWorkers', ...options] = (new URLSearchParams(location.search).get('scenario') ?? 'cspWorkers').split(':');
SCENARIOS[name]!(options).then(
  (value) => { window.__probe.result = { scenario: name, ...value }; window.__probe.done = true; },
  (error: unknown) => { window.__probe.result = { scenario: name, error: String((error as Error)?.stack ?? error).slice(0, 2000), violations }; window.__probe.done = true; },
);
