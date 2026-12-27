// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeCdp, PATTERN_WORKER } from './fakeCdp';
import { PageSession } from './PageSession';
import { secretValuesScript } from './secretValues';

/** A test value derived at run time, so the source holds no secret-shaped literal. */
const derive = (label: string, length = 12): string => createHash('sha256').update(label).digest('hex').slice(0, length);

/** A CDP fake whose Runtime.evaluate runs the expression against the jsdom document of the test. */
function pageOnDocument(): { readonly page: PageSession; readonly cdp: FakeCdp } {
  const cdp = new FakeCdp().on('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression']);
    if (expression === 'location.href') return { result: { value: 'https://app.example/' } };
    return { result: { value: (0, eval)(expression) as unknown } };
  });
  return { page: new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER }), cdp };
}

/** The few parts of the DOM the tests touch; the core project compiles without the DOM library. */
interface DomElement {
  value: string;
  textContent: string | null;
  contentDocument: DomRoot | null;
  attachShadow(init: { mode: 'open' }): DomRoot;
}
interface DomRoot {
  innerHTML: string;
  getElementById(id: string): DomElement | null;
  readonly body: { innerHTML: string };
}
const document = (globalThis as unknown as { document: DomRoot }).document;
const parseXhtml = (markup: string): DomRoot => new (globalThis as unknown as { DOMParser: new () => { parseFromString(source: string, type: string): DomRoot } }).DOMParser().parseFromString(markup, 'application/xhtml+xml');

/** Runs the scan against `root` instead of the global document, as a page whose document is not HTML would. */
const scanOf = (root: DomRoot): string[] => JSON.parse(new Function('document', `return ${secretValuesScript()}`)(root) as string) as string[];
const xhtml = (body: string): string => `<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`;

/** The element with `id` in `root`; the tests only ask for ids they created. */
function byId(root: DomRoot, id: string): DomElement {
  const found = root.getElementById(id);
  if (found === null) throw new Error(`no element ${id}`);
  return found;
}

const fill = (html: string): void => {
  document.body.innerHTML = html;
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('masking of escaped forms', () => {
  it('masks a value with a double quote and a backslash in a result that is an object', async () => {
    const value = `${derive('quote-a')}"${derive('quote-b')}\\${derive('quote-c')}`;
    fill('<input id="pw" type="password">');
    byId(document, 'pw').value = value;
    const { page } = pageOnDocument();
    await page.attach();
    const text = await page.evaluate(`({ field: document.getElementById('pw').value, other: 'kept' })`);
    expect(text, 'the escaped form of the value is replaced and the rest of the object stays').toBe('{"field":"[sensitive field]","other":"kept"}');
  });

  it('masks a value with a line break and a control character in a result that is an object', async () => {
    const value = `${derive('ctl-a')}\n${derive('ctl-b')}\u0001${derive('ctl-c')}`;
    fill('<textarea id="area" name="client_secret"></textarea>');
    byId(document, 'area').value = value;
    const { page } = pageOnDocument();
    await page.attach();
    const text = await page.evaluate(`({ field: document.getElementById('area').value })`);
    expect(text, 'the escaped form of line break and control character is replaced').toBe('{"field":"[sensitive field]"}');
  });

  it('masks a value that was serialized twice', async () => {
    const value = `${derive('twice-a')}"${derive('twice-b')}`;
    fill('<input id="pw" type="password">');
    byId(document, 'pw').value = value;
    const { page } = pageOnDocument();
    await page.attach();
    const text = await page.evaluate(`({ field: JSON.stringify({ inner: document.getElementById('pw').value }) })`);
    expect(text, 'the form escaped twice is replaced').toBe('{"field":"{\\"inner\\":\\"[sensitive field]\\"}"}');
  });

  it('masks the raw value in a result that is a string, as before', async () => {
    const value = `${derive('raw-a')}"${derive('raw-b')}`;
    fill('<input id="pw" type="password">');
    byId(document, 'pw').value = value;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.evaluate(`'typed ' + document.getElementById('pw').value + ' here'`), 'raw form in a string').toBe('typed [sensitive field] here');
  });
});

describe('masking beyond the inputs of the main document', () => {
  const secret = (label: string): string => `${derive(label)}"${derive(`${label}-tail`)}`;

  it('masks a password in an open shadow root, also one nested in another', async () => {
    const outer = secret('shadow-outer');
    const nested = secret('shadow-nested');
    fill('<div id="host"></div>');
    const root = byId(document, 'host').attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="password" id="outer"><div id="inner"></div>';
    byId(root, 'outer').value = outer;
    const inner = byId(root, 'inner').attachShadow({ mode: 'open' });
    inner.innerHTML = '<input type="password" id="deep">';
    byId(inner, 'deep').value = nested;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`a ${outer} b ${JSON.stringify({ v: nested })}`), 'both shadow roots scanned').toBe('a [sensitive field] b {"v":"[sensitive field]"}');
  });

  it('masks a password in a same-origin frame, also one inside a shadow root', async () => {
    const framed = secret('frame');
    const shadowed = secret('frame-in-shadow');
    fill('<iframe id="plain"></iframe><div id="host"></div>');
    const plain = byId(document, 'plain').contentDocument!;
    plain.body.innerHTML = '<input type="password" id="pw">';
    byId(plain, 'pw').value = framed;
    const root = byId(document, 'host').attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe id="inside"></iframe>';
    const inside = byId(root, 'inside').contentDocument!;
    inside.body.innerHTML = '<input type="password" id="pw">';
    byId(inside, 'pw').value = shadowed;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`${framed} | ${shadowed}`), 'both frames scanned').toBe('[sensitive field] | [sensitive field]');
  });

  it('masks a text area that the page marks sensitive, and keeps the text of an ordinary one', async () => {
    const hidden = secret('textarea');
    const ordinary = `${derive('comment')} note`;
    fill('<textarea id="a" name="api_secret"></textarea><textarea id="b" name="comment"></textarea><textarea id="c" autocomplete="one-time-code"></textarea>');
    byId(document, 'a').value = hidden;
    byId(document, 'b').value = ordinary;
    const hint = secret('textarea-hint');
    byId(document, 'c').value = hint;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`${hidden} / ${ordinary} / ${hint}`), 'name and autocomplete hints of text areas').toBe(`[sensitive field] / ${ordinary} / [sensitive field]`);
  });

  it('masks the text of a contenteditable region and of a role textbox element that the page marks sensitive', async () => {
    const editable = secret('editable');
    const textbox = secret('role-textbox');
    const ordinary = `${derive('draft')} draft`;
    const off = secret('not-editable');
    fill('<div id="api_token" contenteditable="true"></div><div id="secret_box" role="textbox"></div><div id="draft" contenteditable></div><div id="token_note" contenteditable="false"></div>');
    byId(document, 'api_token').textContent = editable;
    byId(document, 'secret_box').textContent = textbox;
    byId(document, 'draft').textContent = ordinary;
    byId(document, 'token_note').textContent = off;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`${editable} / ${textbox} / ${ordinary} / ${off}`), 'editable regions by their id hints; a region that is not editable is not a field').toBe(`[sensitive field] / [sensitive field] / ${ordinary} / ${off}`);
  });

  it('keeps masking a password input of the main document and leaves other inputs alone', async () => {
    const password = secret('main');
    const username = `${derive('user')}name`;
    fill('<input id="u" type="text" name="username"><input id="p" type="password">');
    byId(document, 'u').value = username;
    byId(document, 'p').value = password;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`${username} ${password}`), 'main document').toBe(`${username} [sensitive field]`);
  });

  it('survives a frame of another origin that cannot be read', async () => {
    const password = secret('guarded');
    fill('<iframe id="x"></iframe><input id="p" type="password">');
    byId(document, 'p').value = password;
    Object.defineProperty(byId(document, 'x'), 'contentDocument', {
      get() {
        throw new Error('blocked a frame with another origin');
      },
    });
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`v ${password}`), 'other fields still masked').toBe('v [sensitive field]');
  });
});

describe('masking of regions that span several lines', () => {
  it('masks the innerText form of a sensitive contenteditable region and of a role textbox element', async () => {
    const first = derive('lines-first');
    const second = derive('lines-second');
    const third = derive('lines-third');
    fill('<div id="api_token" contenteditable="true"></div><div id="secret_box" role="textbox"></div>');
    for (const [id, tail] of [['api_token', second], ['secret_box', third]] as const) {
      const el = byId(document, id);
      el.textContent = `${first}${tail}`;
      Object.defineProperty(el, 'innerText', { value: `${first}\n${tail}` });
    }
    const { page } = pageOnDocument();
    await page.attach();
    const text = await page.maskSecrets(`page text: ${first}\n${second} and ${first}\n${third} end`);
    expect(text, 'the lines of each region are joined by a line break in innerText').toBe('page text: [sensitive field] and [sensitive field] end');
  });

  it('keeps the text of an ordinary region that spans several lines', async () => {
    const ordinary = `${derive('plain-first')}\n${derive('plain-second')}`;
    fill('<div id="draft" contenteditable="true"></div>');
    const el = byId(document, 'draft');
    el.textContent = ordinary.replace('\n', '');
    Object.defineProperty(el, 'innerText', { value: ordinary });
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(ordinary), 'a region that is not marked sensitive').toBe(ordinary);
  });
});

describe('masking in a document with lower case tag names', () => {
  const secret = (label: string): string => `${derive(label)}"${derive(`${label}-tail`)}`;

  it('masks a password input and a sensitive text area of an XHTML document', () => {
    const password = secret('xhtml-password');
    const area = secret('xhtml-area');
    const doc = parseXhtml(xhtml('<input type="password" id="p"/><textarea id="api_secret"></textarea><input type="text" id="u"/>'));
    byId(doc, 'p').value = password;
    byId(doc, 'api_secret').value = area;
    byId(doc, 'u').value = derive('xhtml-user');
    expect(scanOf(doc).sort(), 'values of the sensitive fields only').toEqual([password, area].sort());
  });

  it('follows a frame of an XHTML document', () => {
    const framed = secret('xhtml-frame');
    const inner = parseXhtml(xhtml('<input type="password" id="p"/>'));
    byId(inner, 'p').value = framed;
    const outer = parseXhtml(xhtml('<iframe id="f"></iframe>'));
    Object.defineProperty(byId(outer, 'f'), 'contentDocument', { value: inner });
    expect(scanOf(outer), 'password input of the frame').toEqual([framed]);
  });
});

describe('depth of the walk', () => {
  it('still scans a password input under deeply nested open shadow roots', async () => {
    const password = `${derive('deep')}"${derive('deep-tail')}`;
    fill('<div id="n"></div>');
    let root: DomRoot = byId(document, 'n').attachShadow({ mode: 'open' });
    for (let level = 0; level < 99; level += 1) {
      root.innerHTML = '<div id="n"></div>';
      root = byId(root, 'n').attachShadow({ mode: 'open' });
    }
    root.innerHTML = '<input type="password" id="pw">';
    byId(root, 'pw').value = password;
    const { page } = pageOnDocument();
    await page.attach();
    expect(await page.maskSecrets(`deep ${password}`), 'a tree far deeper than any component tree').toBe('deep [sensitive field]');
  });
});
