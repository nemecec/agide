import { axLines, descendantIds, editableRoots, fieldsWithParts, findInLines, formatAxLine, text as axText, TEXT_FIELD_ROLES, type AxLine, type AxNode } from './axTree';
import { cdp, type CdpTransport } from './cdp';
import { maskTexts, matchTexts, NotMasked } from './patternMatch';
import { isSensitiveField, redactNetworkUrl, REDACTED, type FieldTraits } from './redaction';
import { ANSWER_LIMIT, truncateAtLine, withNewest } from './results';
import { secretValuesScript, sensitiveValueScript } from './secretValues';
import { RefTable } from './tables';

export interface ConsoleEntry {
  readonly level: string;
  readonly text: string;
  readonly host: string;
  readonly at: number;
}

export interface NetworkEntry {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly host: string;
  status?: number;
  failed?: string;
}

/** An open dialog of a page. Its text is content of the page that nothing can mask while the dialog holds the page, so it is not kept. */
export interface DialogInfo {
  readonly type: string;
}

export interface PageSessionOptions {
  readonly transport: CdpTransport;
  /** Cookies of the tab's URL from its session, for the cookie value masking of script and text results. */
  readonly cookies?: () => Promise<readonly { readonly value: string }[]>;
  readonly now?: () => number;
  readonly loadTimeoutMs?: number;
  /** How long the credential fact may take to read before it counts as unreadable; 5 s by default. */
  readonly factsTimeoutMs?: number;
  /** The file of `patternWorker.ts` in this build. Without it a console pattern and a text that has to be masked are refused. */
  readonly patternWorker?: string | URL;
}

const BUFFER_LIMIT = 1000;
/** Characters of all stored console messages together: each read copies them to a worker. */
const CONSOLE_STORE_LIMIT = 5_000_000;
const CONSOLE_TEXT_LIMIT = 10_000;

/** Bounds the text of a message or an exception after complete secret values have been masked. */
function boundedText(text: string): string {
  if (text.length <= CONSOLE_TEXT_LIMIT) return text;
  let end = CONSOLE_TEXT_LIMIT;
  while (end > 0 && !/[\s"'<>,;]/.test(text.charAt(end - 1))) end--;
  return `${text.slice(0, end)}[cut; the message has ${text.length} characters]`;
}

/** A page can give a request a method of any length. */
const METHOD_LIMIT = 40;
/** The start of a text as a text of its own: a `slice` keeps all of the long one in memory. */
const cutCopy = (text: string, limit: number): string => (text.length > limit ? Buffer.from(text.slice(0, limit)).toString() : text);

/** The name of the isolated world the sensitive fields are read in. */
const FACTS_WORLD = 'agide-credential-facts';

/** The sensitive-field names list the browser module passes through; a script on the page never sees it. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

export class UserMustType extends Error {
  constructor() {
    super('this is a sensitive field; the user must type this');
    this.name = 'UserMustType';
  }
}

export class DialogOpenError extends Error {
  constructor(dialog: DialogInfo) {
    super(`a ${dialog.type} dialog is open; the user must answer it`);
    this.name = 'DialogOpenError';
  }
}

/**
 * CDP behaviour of one tab: the accessibility tree with refs, text, find, input, screenshots, scripts and the
 * console and network buffers (0026 section 3). Text of the page comes back masked, or the call fails; the caller
 * labels and logs it. Built on a `CdpTransport`, so tests run it against a fake. Calls share the session, so a method that
 * sends several steps takes the signal of its call and sends no further one after the call has ended.
 */
export class PageSession {
  readonly refs = new RefTable();
  private readonly consoleBuffer: ConsoleEntry[] = [];
  private readonly networkBuffer: NetworkEntry[] = [];
  private dialogInfo: DialogInfo | undefined;
  private attachedAt: number | undefined;
  private unsubscribe: (() => void) | undefined;
  private host = '';
  private loadWaiters: (() => void)[] = [];
  private readonly sensitiveNames: readonly string[] | undefined;
  /** Execution contexts that are the page's own world of a frame; isolated worlds such as content scripts are not. */
  private readonly pageWorlds = new Set<number>();

  constructor(private readonly options: PageSessionOptions & { readonly sensitiveNames?: readonly string[] }) {
    this.sensitiveNames = options.sensitiveNames;
  }

  get dialog(): DialogInfo | undefined {
    return this.dialogInfo;
  }

  get attachTime(): number | undefined {
    return this.attachedAt;
  }

  /** Enables the domains and starts the buffers. Safe to call twice. */
  async attach(): Promise<void> {
    if (this.unsubscribe) return;
    this.attachedAt = (this.options.now ?? Date.now)();
    this.unsubscribe = this.options.transport.onEvent((method, params) => this.onEvent(method, params));
    const t = this.options.transport;
    await Promise.all(['Page.enable', 'DOM.enable', 'Runtime.enable', 'Network.enable', 'Accessibility.enable'].map((method) => t.send(method)));
    this.host = hostOf(await this.evaluateRaw('location.href'));
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.attachedAt = undefined;
  }

  private onEvent(method: string, params: Record<string, unknown>): void {
    const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
    switch (method) {
      case 'Page.frameNavigated': {
        const frame = params['frame'] as { parentId?: string; url?: string } | undefined;
        if (frame && frame.parentId === undefined) {
          this.refs.invalidate();
          const next = hostOf(frame.url ?? '');
          if (next !== this.host) this.networkBuffer.length = 0;
          this.host = next;
        }
        break;
      }
      case 'Page.loadEventFired': {
        const waiters = this.loadWaiters;
        this.loadWaiters = [];
        for (const wake of waiters) wake();
        break;
      }
      case 'Page.javascriptDialogOpening':
        this.dialogInfo = { type: String(params['type'] ?? 'alert') };
        break;
      case 'Page.javascriptDialogClosed':
        this.dialogInfo = undefined;
        break;
      case 'Runtime.executionContextCreated': {
        const context = params['context'] as { id?: unknown; auxData?: { isDefault?: unknown } } | undefined;
        if (typeof context?.id === 'number' && context.auxData?.isDefault === true) this.pageWorlds.add(context.id);
        break;
      }
      case 'Runtime.executionContextDestroyed':
        this.pageWorlds.delete(num(params['executionContextId']));
        break;
      case 'Runtime.executionContextsCleared':
        this.pageWorlds.clear();
        break;
      case 'Runtime.consoleAPICalled': {
        if (!this.fromPageWorld(params['executionContextId'])) break;
        const args = (params['args'] as { value?: unknown; description?: string }[] | undefined) ?? [];
        const text = args.map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description ?? ''))).join(' ');
        this.keepMessage({ level: String(params['type'] ?? 'log'), text, host: this.host, at: num(params['timestamp']) });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const details = params['exceptionDetails'] as { text?: string; executionContextId?: unknown; exception?: { description?: string } } | undefined;
        if (!this.fromPageWorld(details?.executionContextId)) break;
        this.keepMessage({ level: 'error', text: details?.exception?.description ?? details?.text ?? 'exception', host: this.host, at: 0 });
        break;
      }
      case 'Network.requestWillBeSent': {
        const request = params['request'] as { url?: string; method?: string } | undefined;
        const url = redactNetworkUrl(request?.url ?? '');
        this.push(this.networkBuffer, { requestId: String(params['requestId']), method: cutCopy(request?.method ?? 'GET', METHOD_LIMIT), url, host: hostOf(url) });
        break;
      }
      case 'Network.responseReceived': {
        const entry = this.networkBuffer.find((candidate) => candidate.requestId === params['requestId']);
        const response = params['response'] as { status?: number } | undefined;
        if (entry && response?.status !== undefined) entry.status = response.status;
        break;
      }
      case 'Network.loadingFailed': {
        const entry = this.networkBuffer.find((candidate) => candidate.requestId === params['requestId']);
        if (entry) entry.failed = String(params['errorText'] ?? 'failed');
        break;
      }
      default:
    }
  }

  /**
   * Console messages and exceptions are kept only from a context the session saw created as a frame's default world.
   * Content scripts of extensions run in isolated worlds and their output can carry what they read from the page or the
   * extension's storage, so it never reaches an agent; a context the session was not told about is left out too.
   */
  private fromPageWorld(contextId: unknown): boolean {
    return typeof contextId === 'number' && this.pageWorlds.has(contextId);
  }

  private push<T>(buffer: T[], entry: T): void {
    buffer.push(entry);
    if (buffer.length > BUFFER_LIMIT) buffer.shift();
  }

  /** Stores a message as a whole or not at all: a cut would leave a part of a secret value that the masking does not know. */
  private keepMessage(entry: ConsoleEntry): void {
    const { length } = entry.text;
    this.push(this.consoleBuffer, length > CONSOLE_STORE_LIMIT ? { ...entry, text: `[left out; the message has more than ${CONSOLE_STORE_LIMIT} characters]` } : entry);
    let stored = this.consoleBuffer.reduce((sum, { text }) => sum + text.length, 0);
    while (stored > CONSOLE_STORE_LIMIT) stored -= this.consoleBuffer.shift()?.text.length ?? 0;
  }

  private assertNoDialog(): void {
    if (this.dialogInfo) throw new DialogOpenError(this.dialogInfo);
  }

  private async evaluateRaw(expression: string): Promise<string> {
    const answer = await cdp<{ result?: { value?: unknown } }>(this.options.transport, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    const value = answer.result?.value;
    return typeof value === 'string' ? value : JSON.stringify(value ?? null);
  }

  /**
   * Runs a script about the fields in an isolated world of the main frame: it sees the same document, and scripts of the page
   * cannot replace the DOM functions, prototypes and globals that it calls. Fails when the page has no such world.
   */
  private async evaluateApart(expression: string): Promise<unknown> {
    const t = this.options.transport;
    const { frameTree } = await cdp<{ frameTree?: { frame?: { id?: unknown } } }>(t, 'Page.getFrameTree');
    const frameId = frameTree?.frame?.id;
    if (typeof frameId !== 'string') throw new Error('the page has no main frame');
    const { executionContextId } = await cdp<{ executionContextId?: unknown }>(t, 'Page.createIsolatedWorld', { frameId, worldName: FACTS_WORLD });
    if (typeof executionContextId !== 'number') throw new Error('the page has no isolated world');
    const answer = await cdp<{ result?: { value?: unknown } }>(t, 'Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: true });
    return answer.result?.value;
  }

  async location(): Promise<{ readonly url: string; readonly title: string }> {
    const raw = await this.evaluateRaw('JSON.stringify({url: location.href, title: document.title})');
    return JSON.parse(raw) as { url: string; title: string };
  }

  /** Loads `url` with `Page.navigate` and waits for the load event, 30 s at most. */
  async navigate(url: string): Promise<{ readonly url: string; readonly title: string; readonly error?: string }> {
    this.assertNoDialog();
    const loaded = new Promise<void>((resolve) => {
      this.loadWaiters.push(resolve);
      setTimeout(resolve, this.options.loadTimeoutMs ?? 30_000).unref?.();
    });
    const answer = await cdp<{ errorText?: string }>(this.options.transport, 'Page.navigate', { url });
    if (answer.errorText) return { ...(await this.location()), error: answer.errorText };
    await loaded;
    return this.location();
  }

  private async isSensitiveNode(backendNodeId: number): Promise<boolean> {
    const { node } = await cdp<{ node: { nodeName?: string; attributes?: string[] } }>(this.options.transport, 'DOM.describeNode', { backendNodeId });
    const attributes = node.attributes ?? [];
    const attribute = (name: string): string | undefined => {
      const at = attributes.indexOf(name);
      return at >= 0 && at % 2 === 0 ? attributes[at + 1] : undefined;
    };
    // Another element can have the attribute too, and holds what the user writes all the same.
    const type = node.nodeName?.toLowerCase() === 'input' ? attribute('type') : undefined;
    return isSensitiveField({ type, autocomplete: attribute('autocomplete'), name: attribute('name'), id: attribute('id') }, this.sensitiveNames);
  }

  /** For the tree: a field that cannot be read, such as one that the page has removed, shows no value. */
  private async hidesValue(backendNodeId: number): Promise<boolean> {
    return this.isSensitiveNode(backendNodeId).catch(() => true);
  }

  private async axNodes(): Promise<AxNode[]> {
    const { nodes } = await cdp<{ nodes: AxNode[] }>(this.options.transport, 'Accessibility.getFullAXTree');
    return nodes;
  }

  /** The accessibility tree as text, with a ref per node that has a DOM node. Sensitive fields show no value. */
  async readPage(input: { readonly filter?: 'interactive' | 'all'; readonly depth?: number; readonly maxChars?: number; readonly refId?: string }): Promise<string> {
    this.assertNoDialog();
    const nodes = await this.axNodes();
    const editable = await this.sensitiveEditableContent(nodes);
    const lines = await this.withoutSensitiveValues(
      axLines(nodes, {
        filter: input.filter ?? 'all',
        depth: input.depth ?? 15,
        hiddenNodeIds: editable.below,
        ...(input.refId === undefined ? {} : { fromBackendNodeId: this.refs.resolve(input.refId) }),
      }),
      editable.roots,
      editable.texts,
    );
    const out = lines.map((line) => formatAxLine(line, line.backendNodeId === undefined ? undefined : this.refs.assign(line.backendNodeId), line.value));
    return truncateAtLine(out.join('\n'), input.maxChars ?? ANSWER_LIMIT).text;
  }

  /**
   * The nodes below a contenteditable region that the page marks sensitive and below a sensitive field with parts, and the
   * backend ids of the regions themselves. Chromium lists such a region as a `generic` node with the property `editable`, or with the role of its
   * element (a heading, for example) and the text as its value, so the text field roles of `withoutSensitiveValues`
   * never see it.
   */
  private async sensitiveEditableContent(nodes: readonly AxNode[]): Promise<{ readonly below: Set<string>; readonly roots: ReadonlySet<number>; readonly texts: readonly string[] }> {
    const editable = new Set(editableRoots(nodes));
    const sensitive: AxNode[] = [];
    for (const node of new Set([...editable, ...fieldsWithParts(nodes)])) {
      if (await this.hidesValue(node.backendDOMNodeId ?? 0)) sensitive.push(node);
    }
    const regions = sensitive.filter((node) => editable.has(node));
    const inRegions = descendantIds(nodes, regions);
    const own = regions.map((region) => axText(region.value));
    const inner = nodes.filter((node) => inRegions.has(node.nodeId) && axText(node.role) === 'StaticText').map((node) => axText(node.name));
    return {
      below: descendantIds(nodes, sensitive),
      roots: new Set(regions.flatMap((region) => (region.backendDOMNodeId === undefined ? [] : [region.backendDOMNodeId]))),
      texts: [...own, ...inner].filter((value) => value !== ''),
    };
  }

  /**
   * Sensitive fields of the tree show no value, whatever their role, and the nodes under them (the text of a contenteditable
   * region) are left out, so neither a listing nor a match can tell what the field holds or how long it is. The rest is
   * masked like every other text of the page.
   */
  private async withoutSensitiveValues(lines: readonly AxLine[], sensitiveRoots: ReadonlySet<number> = new Set(), sensitiveTexts: readonly string[] = []): Promise<AxLine[]> {
    const out: AxLine[] = [];
    const secrets: string[] = [...sensitiveTexts];
    let hiddenBelow: number | undefined;
    for (const [at, line] of lines.entries()) {
      if (hiddenBelow !== undefined && line.depth > hiddenBelow) continue;
      hiddenBelow = undefined;
      if (line.backendNodeId !== undefined && sensitiveRoots.has(line.backendNodeId)) {
        out.push({ ...line, name: '', value: '' });
        continue;
      }
      const hasContent = line.value !== '' || (TEXT_FIELD_ROLES.has(line.role) && (lines[at + 1]?.depth ?? -1) > line.depth);
      const sensitive = line.protected || (hasContent && line.backendNodeId !== undefined && (await this.hidesValue(line.backendNodeId)));
      if (sensitive) hiddenBelow = line.depth;
      if (sensitive && line.value.replace(/\u2022/g, '') !== '') secrets.push(line.value);
      out.push(sensitive ? { ...line, value: '' } : line);
    }
    const masked = await this.maskTexts(out.flatMap((line) => [line.name, line.value]), secrets);
    return out.map((line, at) => ({ ...line, name: masked[2 * at]!, value: masked[2 * at + 1]! }));
  }

  /** Refs of nodes whose role, name or value contains `query`, at most 20, with a note when more match. */
  async find(query: string): Promise<string> {
    this.assertNoDialog();
    const nodes = await this.axNodes();
    const editable = await this.sensitiveEditableContent(nodes);
    const lines = await this.withoutSensitiveValues(axLines(nodes, { filter: 'all', depth: 100, hiddenNodeIds: editable.below }), editable.roots, editable.texts);
    const { matches, total } = findInLines(lines, query);
    if (matches.length === 0) return `No elements match "${query}" (matching is literal, not semantic).`;
    const rows = matches.map((line: AxLine) => formatAxLine({ ...line, depth: 0, value: '' }, this.refs.assign(line.backendNodeId ?? 0), ''));
    const note = total > matches.length ? `\n${total - matches.length} more match; narrow the query.` : '';
    return `${rows.join('\n')}${note}\n(matching is literal on role, name and value)`;
  }

  /** `innerText` of the main frame, article or main content first, masked. */
  async pageText(): Promise<string> {
    this.assertNoDialog();
    return this.maskSecrets(await this.evaluateRaw(`(() => { const main = document.querySelector('article, main'); const text = document.body ? document.body.innerText : ''; const lead = main ? main.innerText : ''; return lead && lead !== text ? lead + '\\n\\n' + text : text; })()`));
  }

  /** Runs a script and returns its value as text, or throws the text of its exception, with cookie values and sensitive field values masked. */
  async evaluate(code: string): Promise<string> {
    this.assertNoDialog();
    const { result, exceptionDetails } = await cdp<{ result?: { value?: unknown; description?: string; type?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      this.options.transport,
      'Runtime.evaluate',
      { expression: code, replMode: true, awaitPromise: true, returnByValue: true },
    );
    if (exceptionDetails) throw new Error(boundedText(await this.maskSecrets(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'script failed')));
    const value = result?.value;
    const text = value === undefined ? (result?.description ?? 'undefined') : typeof value === 'string' ? value : JSON.stringify(value);
    return this.maskSecrets(text);
  }

  /** Masks cookie values and the current values of sensitive inputs in `text`. */
  async maskSecrets(text: string): Promise<string> {
    return (await this.maskTexts([text]))[0]!;
  }

  /** A page whose fields cannot be read fails the call, as a search that does not end does. `shown`: what the tree gave of sensitive fields. */
  private async maskTexts(texts: readonly string[], shown: readonly string[] = []): Promise<readonly string[]> {
    const cookies = await (this.options.cookies?.() ?? Promise.resolve([]));
    const fields = await this.evaluateApart(secretValuesScript(this.sensitiveNames)).catch(() => undefined);
    if (typeof fields !== 'string') throw new NotMasked('its sensitive fields could not be read; ask again when the page has loaded');
    return maskTexts(this.options.patternWorker, texts, { cookies, fields, shown });
  }

  /**
   * Whether a sensitive field of the document, its open shadow roots or its readable frames holds a non-empty value: the
   * fact of the credential gate. The scan returns a boolean only. Any failure, and a read that takes longer than
   * `factsTimeoutMs`, answers `true`, so the gate stays closed when the fact cannot be read; an open dialog throws as it
   * does for the tools.
   */
  async hasSensitiveValue(): Promise<boolean> {
    this.assertNoDialog();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.options.factsTimeoutMs ?? 5_000);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.readSensitiveValue(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readSensitiveValue(): Promise<boolean> {
    try {
      // A script that throws has no value, so only a plain `false` opens the gate.
      return (await this.evaluateApart(sensitiveValueScript(this.sensitiveNames))) !== false;
    } catch {
      return true;
    }
  }

  private async viewport(): Promise<{ readonly width: number; readonly height: number }> {
    const metrics = await cdp<{ cssVisualViewport?: { clientWidth: number; clientHeight: number } }>(this.options.transport, 'Page.getLayoutMetrics');
    return { width: Math.round(metrics.cssVisualViewport?.clientWidth ?? 800), height: Math.round(metrics.cssVisualViewport?.clientHeight ?? 600) };
  }

  /** PNG at the frame of CSS pixels at scale 1; `scale` shrinks the returned image only. */
  async screenshot(input: { readonly scale?: number; readonly region?: readonly [number, number, number, number] } = {}): Promise<{ readonly data: string; readonly width: number; readonly height: number; readonly frame: { readonly width: number; readonly height: number } }> {
    this.assertNoDialog();
    const frame = await this.viewport();
    const [x0, y0, x1, y1] = input.region ?? [0, 0, frame.width, frame.height];
    const clip = { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0), scale: input.scale ?? 1 };
    const shot = await cdp<{ data: string }>(this.options.transport, 'Page.captureScreenshot', { format: 'png', clip });
    return { data: shot.data, width: Math.round(clip.width * clip.scale), height: Math.round(clip.height * clip.scale), frame };
  }

  private async centerOf(ref: string): Promise<{ readonly x: number; readonly y: number }> {
    const backendNodeId = this.refs.resolve(ref);
    await this.options.transport.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const { quads } = await cdp<{ quads: number[][] }>(this.options.transport, 'DOM.getContentQuads', { backendNodeId });
    const quad = quads[0];
    if (!quad || quad.length < 8) throw new Error(`${ref} has no visible box`);
    const xs = [quad[0], quad[2], quad[4], quad[6]] as number[];
    const ys = [quad[1], quad[3], quad[5], quad[7]] as number[];
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
  }

  /** Sends one step of a call to the page, unless the call has ended. */
  private async send(signal: AbortSignal | undefined, method: string, params: Record<string, unknown>): Promise<unknown> {
    signal?.throwIfAborted();
    return this.options.transport.send(method, params);
  }

  private inputTail: Promise<unknown> = Promise.resolve();

  private async inputUnit<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    this.assertNoDialog();
    signal?.throwIfAborted();
    let started = false;
    const run = this.inputTail.then(() => {
      started = true;
      signal?.throwIfAborted();
      this.assertNoDialog();
      return work();
    });
    this.inputTail = run.catch(() => undefined);
    let abort = (): void => undefined;
    const ended = new Promise<never>((_resolve, reject) => {
      abort = () => { if (!started) reject(signal?.reason); };
      signal?.addEventListener('abort', abort, { once: true });
    });
    try { return await Promise.race([run, ended]); }
    finally { signal?.removeEventListener('abort', abort); }
  }

  /** Sends a press and its release, after the pointer `move` when given. The release follows the press also when the call ends in between, so no key or button stays down. */
  private async press(signal: AbortSignal | undefined, method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent', down: Record<string, unknown>, up: Record<string, unknown>, move?: Record<string, unknown>): Promise<void> {
    return this.inputUnit(signal, async () => {
      if (move !== undefined) await this.send(signal, method, move);
      signal?.throwIfAborted();
      let failed = false;
      try {
        await this.options.transport.send(method, down);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try { await this.options.transport.send(method, up); }
        catch (error) { if (!failed) throw error; }
      }
    });
  }

  private modifierBits(modifiers: string | undefined): number {
    const names = (modifiers ?? '').toLowerCase().split('+');
    return (names.includes('alt') ? 1 : 0) | (names.includes('ctrl') || names.includes('control') ? 2 : 0) | (names.includes('meta') || names.includes('cmd') ? 4 : 0) | (names.includes('shift') ? 8 : 0);
  }

  async click(input: { readonly coordinate?: readonly [number, number] | undefined; readonly ref?: string | undefined; readonly button?: 'left' | 'right'; readonly count?: number; readonly modifiers?: string | undefined }, signal?: AbortSignal): Promise<string> {
    this.assertNoDialog();
    const point = input.ref !== undefined ? await this.centerOf(input.ref) : input.coordinate ? { x: input.coordinate[0], y: input.coordinate[1] } : undefined;
    if (!point) throw new Error('click needs a coordinate or a ref');
    const button = input.button ?? 'left';
    const modifiers = this.modifierBits(input.modifiers);
    // The move names no button: with one, the page sees a pointer that moves with the button held down.
    const move = { type: 'mouseMoved', x: point.x, y: point.y, modifiers };
    for (let click = 1; click <= (input.count ?? 1); click++) {
      const event = { x: point.x, y: point.y, button, clickCount: click, modifiers };
      await this.press(signal, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...event }, { type: 'mouseReleased', ...event }, click === 1 ? move : undefined);
    }
    return `Clicked at (${Math.round(point.x)}, ${Math.round(point.y)})`;
  }

  async hover(input: { readonly coordinate?: readonly [number, number] | undefined; readonly ref?: string | undefined }, signal?: AbortSignal): Promise<string> {
    const point = input.ref !== undefined ? await this.centerOf(input.ref) : input.coordinate ? { x: input.coordinate[0], y: input.coordinate[1] } : undefined;
    if (!point) throw new Error('hover needs a coordinate or a ref');
    await this.inputUnit(signal, () => this.send(signal, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }));
    return `Hovered at (${Math.round(point.x)}, ${Math.round(point.y)})`;
  }

  /** Drags with the left button. A call that ends after the press releases outside the viewport. */
  async drag(from: readonly [number, number], to: readonly [number, number], signal?: AbortSignal): Promise<string> {
    return this.inputUnit(signal, async () => {
      const t = this.options.transport;
      let end: readonly [number, number] = [-1, -1];
      let failed = false;
      try {
        await this.send(signal, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from[0], y: from[1], button: 'left', clickCount: 1 });
        await this.send(signal, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: to[0], y: to[1], button: 'left' });
        signal?.throwIfAborted();
        end = to;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try { await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end[0], y: end[1], button: 'left', clickCount: 1 }); }
        catch (error) { if (!failed) throw error; }
      }
      return `Dragged from (${from[0]}, ${from[1]}) to (${to[0]}, ${to[1]})`;
    });
  }

  async scroll(input: { readonly coordinate?: readonly [number, number] | undefined; readonly direction: 'up' | 'down' | 'left' | 'right'; readonly amount?: number | undefined }, signal?: AbortSignal): Promise<string> {
    const frame = await this.viewport();
    const [x, y] = input.coordinate ?? [frame.width / 2, frame.height / 2];
    const step = (input.amount ?? 3) * 100;
    const deltaX = input.direction === 'left' ? -step : input.direction === 'right' ? step : 0;
    const deltaY = input.direction === 'up' ? -step : input.direction === 'down' ? step : 0;
    await this.inputUnit(signal, () => this.send(signal, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY }));
    return `Scrolled ${input.direction} by ${input.amount ?? 3}`;
  }

  async scrollTo(ref: string): Promise<string> {
    await this.options.transport.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: this.refs.resolve(ref) });
    return `Scrolled ${ref} into view`;
  }

  /** Text of the focused element's traits, read before typing so a sensitive field refuses the input. */
  private async focusedTraits(): Promise<FieldTraits & { readonly value: string; readonly editable: boolean }> {
    const raw = await this.evaluateRaw(
      `(() => { const el = document.activeElement; if (!el) return JSON.stringify({}); return JSON.stringify({ type: el.type, autocomplete: el.autocomplete, name: el.name, id: el.id, value: el.value ?? '', editable: el.isContentEditable === true || 'value' in el }); })()`,
    );
    return JSON.parse(raw) as FieldTraits & { value: string; editable: boolean };
  }

  async type(text: string, signal?: AbortSignal): Promise<string> {
    this.assertNoDialog();
    const before = await this.focusedTraits();
    if (isSensitiveField(before, this.sensitiveNames)) throw new UserMustType();
    await this.send(signal, 'Input.insertText', { text });
    const after = await this.focusedTraits();
    if (before.editable && after.value === before.value && text !== '') {
      for (const char of text) await this.send(signal, 'Input.dispatchKeyEvent', { type: 'char', text: char });
    }
    return `Typed ${text.length} characters`;
  }

  async key(spec: string, repeat = 1, signal?: AbortSignal): Promise<string> {
    this.assertNoDialog();
    const parts = spec.split('+');
    const name = parts.pop() ?? '';
    const modifiers = this.modifierBits(parts.join('+'));
    const keys: Record<string, { key: string; code: string; vk: number; text?: string }> = {
      enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
      tab: { key: 'Tab', code: 'Tab', vk: 9 },
      escape: { key: 'Escape', code: 'Escape', vk: 27 },
      esc: { key: 'Escape', code: 'Escape', vk: 27 },
      backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
      delete: { key: 'Delete', code: 'Delete', vk: 46 },
      arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
      arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
      arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
      arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
      space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    };
    const known = keys[name.toLowerCase()];
    const def = known ?? { key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, vk: name.length === 1 ? name.toUpperCase().charCodeAt(0) : 0, ...(name.length === 1 ? { text: name } : {}) };
    const event = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, modifiers };
    const down = def.text !== undefined && modifiers === 0 ? { type: 'keyDown', ...event, text: def.text } : { type: 'rawKeyDown', ...event };
    for (let i = 0; i < repeat; i++) await this.press(signal, 'Input.dispatchKeyEvent', down, { type: 'keyUp', ...event });
    return `Pressed ${spec}`;
  }

  /** Sets a field through the native value setter and fires `input` and `change`; refuses sensitive fields. */
  async formInput(ref: string, value: string | boolean | number, signal?: AbortSignal): Promise<string> {
    this.assertNoDialog();
    const backendNodeId = this.refs.resolve(ref);
    if (await this.isSensitiveNode(backendNodeId)) throw new UserMustType();
    const { object } = await cdp<{ object: { objectId: string } }>(this.options.transport, 'DOM.resolveNode', { backendNodeId });
    signal?.throwIfAborted();
    const answer = await cdp<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(this.options.transport, 'Runtime.callFunctionOn', {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function (value) {
        const el = this;
        if (el instanceof HTMLSelectElement) {
          const option = [...el.options].find((o) => o.value === String(value) || o.text === String(value));
          if (!option) return 'no option ' + value;
          el.value = option.value;
        } else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          el.checked = Boolean(value);
        } else {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value));
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'ok';
      }`,
      arguments: [{ value }],
    });
    if (answer.exceptionDetails) throw new Error(`could not set ${ref}`);
    if (answer.result?.value !== 'ok') throw new Error(String(answer.result?.value));
    return `Set ${ref}`;
  }

  /** The number of the highlight on the page. */
  private highlightOwner = 0;

  /** Highlights a node by ref or a rectangle, or clears the overlay; returns its owner for cleanup. The page cannot see a CDP overlay. */
  async highlight(target: { readonly ref?: string; readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } } | undefined, signal?: AbortSignal, previousOwner = this.highlightOwner): Promise<number> {
    const t = this.options.transport;
    await t.send('Overlay.enable');
    if (target === undefined) {
      if (previousOwner === this.highlightOwner) await t.send('Overlay.hideHighlight');
      return previousOwner;
    }
    const color = { r: 255, g: 107, b: 0, a: 0.35 };
    const border = { ...color, a: 1 };
    if (target.ref !== undefined) {
      const backendNodeId = this.refs.resolve(target.ref);
      return this.draw(signal, 'Overlay.highlightNode', { backendNodeId, highlightConfig: { contentColor: color, borderColor: border } });
    }
    return target.rect === undefined ? previousOwner : this.draw(signal, 'Overlay.highlightRect', { ...target.rect, color, outlineColor: border });
  }

  /** Draws a highlight in place of the one on the page, which stays, with its owner, when the page refuses the draw. */
  private async draw(signal: AbortSignal | undefined, method: 'Overlay.highlightNode' | 'Overlay.highlightRect', params: Record<string, unknown>): Promise<number> {
    signal?.throwIfAborted();
    const replaced = this.highlightOwner;
    const owner = ++this.highlightOwner;
    try {
      await this.options.transport.send(method, params);
    } catch (error) {
      if (this.highlightOwner === owner) this.highlightOwner = replaced;
      throw error;
    }
    return owner;
  }

  /**
   * The console messages of the page's host. They are masked first, so that neither the match of a pattern nor the count tells
   * what a masked value holds. The answer holds the newest that fit. `clear` empties the store after `give` has taken the
   * answer; messages that arrive while the masking or a pattern runs stay.
   */
  async readConsole(input: { readonly pattern?: string | undefined; readonly onlyErrors?: boolean | undefined; readonly limit?: number | undefined; readonly clear?: boolean | undefined }, give: (answer: string) => string = (answer) => answer): Promise<string> {
    const { host, attachedAt } = this;
    const { pattern, limit = 100 } = input;
    const { patternWorker } = this.options;
    if (pattern !== undefined && patternWorker === undefined) throw new Error('console messages cannot be filtered by a pattern here; leave the pattern out');
    const read = [...this.consoleBuffer];
    const rows = read.filter((entry) => entry.host === host && (!input.onlyErrors || entry.level === 'error'));
    const asked = pattern === undefined ? rows.slice(-limit) : rows;
    const masked = await this.maskTexts(asked.map((entry) => entry.text));
    let shown = asked.map((entry, index) => ({ level: entry.level, text: masked[index]! }));
    let count = rows.length;
    if (pattern !== undefined && patternWorker !== undefined) {
      const matches = await matchTexts(patternWorker, pattern, masked);
      shown = shown.filter((_, index) => matches[index]);
      count = shown.length;
    }
    const since = attachedAt === undefined ? 'unknown' : new Date(attachedAt).toISOString();
    const lines = shown.slice(-limit).map(({ level, text }) => `[${level}] ${boundedText(text)}`);
    const answer = give(withNewest(`Console messages of ${host || 'this page'} since the debugger attached (${since}); ${count} match`, lines));
    if (input.clear) this.consoleBuffer.splice(0, Infinity, ...this.consoleBuffer.filter((entry) => !read.includes(entry)));
    return answer;
  }

  readNetwork(input: { readonly urlPattern?: string | undefined; readonly limit?: number | undefined; readonly clear?: boolean | undefined }): string {
    const rows = this.networkBuffer.filter((entry) => input.urlPattern === undefined || entry.url.includes(input.urlPattern));
    const line = (entry: NetworkEntry) => `${entry.method} ${entry.url} ${entry.failed !== undefined ? `failed: ${entry.failed}` : (entry.status ?? 'pending')}`;
    const lines = rows.slice(-(input.limit ?? 100)).map(line);
    if (input.clear) this.networkBuffer.length = 0;
    return withNewest(`Network requests since the debugger attached or the last navigation to another domain; headers and bodies are not shown (${REDACTED} values hide secrets in URLs)`, lines);
  }
}
