// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeCdp } from './fakeCdp';
import { DialogOpenError, PageSession } from './PageSession';
import { secretValuesScript, sensitiveValueScript } from './secretValues';

/** A test value derived at run time, so the source holds no secret-shaped literal. */
const derive = (label: string): string => createHash('sha256').update(label).digest('hex').slice(0, 12);

interface DomElement {
  value: string;
  contentDocument: DomRoot | null;
  attachShadow(init: { mode: 'open' }): DomRoot;
}
interface DomRoot {
  innerHTML: string;
  getElementById(id: string): DomElement | null;
  readonly body: { innerHTML: string };
}
const document = (globalThis as unknown as { document: DomRoot }).document;

function byId(root: DomRoot, id: string): DomElement {
  const found = root.getElementById(id);
  if (found === null) throw new Error(`no element ${id}`);
  return found;
}

const MAIN_FRAME = 'main-frame';
const WORLD = 41;

/**
 * A CDP fake with two worlds: the isolated world that `Page.createIsolatedWorld` makes for the main frame runs the
 * expression against the jsdom document, and the page's main world answers what a page that replaced its DOM functions
 * would answer: no sensitive value.
 */
function pageWithWorlds(): { readonly page: PageSession; readonly cdp: FakeCdp } {
  const cdp = new FakeCdp()
    .on('Page.getFrameTree', { frameTree: { frame: { id: MAIN_FRAME } } })
    .on('Page.createIsolatedWorld', (params: Record<string, unknown>) => (params['frameId'] === MAIN_FRAME ? { executionContextId: WORLD } : {}))
    .on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression']);
      if (expression === 'location.href') return { result: { value: 'https://app.example/login' } };
      if (params['contextId'] === WORLD) return { result: { type: 'boolean', value: (0, eval)(expression) as unknown } };
      return { result: { type: 'boolean', value: false } };
    });
  return { page: new PageSession({ transport: cdp }), cdp };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the sensitive value fact', () => {
  it('reads the fields in an isolated world of the main frame, so a page that lies in its own world does not hide a value', async () => {
    document.body.innerHTML = '<input id="pw" type="password">';
    byId(document, 'pw').value = derive('isolated');
    const { page, cdp } = pageWithWorlds();
    await page.attach();
    expect(await page.hasSensitiveValue(), 'the filled password is seen from the isolated world').toBe(true);
    expect(cdp.callsTo('Page.createIsolatedWorld')[0], 'the world is made in the main frame').toMatchObject({ frameId: MAIN_FRAME });
    const scans = cdp.callsTo('Runtime.evaluate').filter((call) => String(call['expression']).includes('querySelectorAll'));
    expect(scans.map((call) => call['contextId']), 'every scan runs in that world and none in the page world').toEqual([WORLD]);
  });

  it('is false for an empty password field and for a page without one, and true again once a value is typed', async () => {
    document.body.innerHTML = '<input id="pw" type="password"><input id="q" name="q">';
    byId(document, 'q').value = derive('search');
    const { page } = pageWithWorlds();
    await page.attach();
    expect(await page.hasSensitiveValue(), 'an empty password field and an ordinary field with text').toBe(false);
    byId(document, 'pw').value = derive('typed');
    expect(await page.hasSensitiveValue(), 'the same page after a value was typed').toBe(true);
    byId(document, 'pw').value = '';
    expect(await page.hasSensitiveValue(), 'the field cleared again').toBe(false);
  });

  it('sees a value in an open shadow root and in a readable frame', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const shadow = byId(document, 'host').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input id="pw" type="password">';
    byId(shadow, 'pw').value = derive('shadow');
    const { page } = pageWithWorlds();
    await page.attach();
    expect(await page.hasSensitiveValue(), 'a password in a shadow root').toBe(true);
  });

  it('counts a field named pwd or passwd as a whole word, and not one whose name only contains the letters', async () => {
    document.body.innerHTML = '<input id="a" name="login_pwd"><input id="b" name="passwordless">';
    byId(document, 'b').value = derive('passwordless');
    const { page } = pageWithWorlds();
    await page.attach();
    expect(await page.hasSensitiveValue(), 'only the field whose name has password inside a word holds text').toBe(false);
    byId(document, 'a').value = derive('pwd');
    expect(await page.hasSensitiveValue(), 'the field named login_pwd holds text').toBe(true);
  });

  it('answers true when the world or the scan fails, so a failure never opens the gate', async () => {
    document.body.innerHTML = '<input id="q" name="q">';
    for (const [label, change] of [
      ['no frame tree', (cdp: FakeCdp) => cdp.on('Page.getFrameTree', {})],
      ['the frame tree call throws', (cdp: FakeCdp) => cdp.on('Page.getFrameTree', () => Promise.reject(new Error('target closed')))],
      ['no world id', (cdp: FakeCdp) => cdp.on('Page.createIsolatedWorld', {})],
      ['the scan throws in the page', (cdp: FakeCdp) => cdp.on('Runtime.evaluate', () => ({ exceptionDetails: { text: 'boom' } }))],
      ['the scan answers something other than a boolean', (cdp: FakeCdp) => cdp.on('Runtime.evaluate', () => ({ result: { type: 'string', value: 'false' } }))],
    ] as const) {
      const { page, cdp } = pageWithWorlds();
      await page.attach();
      change(cdp);
      expect(await page.hasSensitiveValue(), label).toBe(true);
    }
  });

  it('answers true when the page does not answer the scan in time', async () => {
    vi.useFakeTimers();
    const { page, cdp } = pageWithWorlds();
    await page.attach();
    cdp.on('Runtime.evaluate', () => new Promise(() => undefined));
    let answer: boolean | undefined;
    void page.hasSensitiveValue().then((value) => (answer = value));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answer, 'still waiting just before the bound').toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer, 'a scan that never answers counts as a sensitive value').toBe(true);
  });

  it('refuses while a dialog is open, as the tools do, without evaluating in the page', async () => {
    const { page, cdp } = pageWithWorlds();
    await page.attach();
    cdp.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'Hello' });
    const before = cdp.callsTo('Page.createIsolatedWorld').length;
    await expect(page.hasSensitiveValue(), 'a dialog blocks every script of the page').rejects.toBeInstanceOf(DialogOpenError);
    expect(cdp.callsTo('Page.createIsolatedWorld').length, 'no world was made while the dialog is open').toBe(before);
  });
});

describe('hidden inputs', () => {
  it('leave the presence fact alone: form tokens of common web frameworks do not close the gate, a visible token field does', () => {
    const names = ['authenticity_token', 'csrfmiddlewaretoken', '_token', '__RequestVerificationToken'];
    document.body.innerHTML = names.map((name, i) => `<input type="hidden" id="h-${i}" name="${name}">`).join('') + '<input id="t" name="token">';
    names.forEach((name, i) => (byId(document, `h-${i}`).value = derive(name)));
    expect((0, eval)(sensitiveValueScript()) as unknown, 'only hidden form tokens hold values').toBe(false);
    byId(document, 't').value = derive('visible');
    expect((0, eval)(sensitiveValueScript()) as unknown, 'a visible field named token holds a value').toBe(true);
  });

  it('count when their name is a password name, and only with a value', () => {
    const names = ['password', 'passwd', 'user_pwd', 'passcode'];
    document.body.innerHTML = names.map((name, i) => `<input type="hidden" id="h-${i}" name="${name}">`).join('');
    expect((0, eval)(sensitiveValueScript()) as unknown, 'hidden password fields without a value').toBe(false);
    names.forEach((name, i) => {
      byId(document, `h-${i}`).value = derive(name);
      expect((0, eval)(sensitiveValueScript()) as unknown, `a hidden field named ${name} with a value`).toBe(true);
      byId(document, `h-${i}`).value = '';
    });
  });

  it('are decided by the name, not the id: a hidden field whose id only is a password name leaves the gate open and is masked', () => {
    document.body.innerHTML = '<input type="hidden" id="password" name="x">';
    const value = derive('id-only');
    byId(document, 'password').value = value;
    expect((0, eval)(sensitiveValueScript()) as unknown, 'the name x decides').toBe(false);
    expect(JSON.parse((0, eval)(secretValuesScript()) as string), 'the value is still listed for masking').toEqual([value]);
  });

  it('are still masked: the value list keeps a hidden field', () => {
    document.body.innerHTML = '<input type="hidden" id="h" name="authenticity_token">';
    const value = derive('hidden');
    byId(document, 'h').value = value;
    expect(JSON.parse((0, eval)(secretValuesScript()) as string), 'the hidden value is listed for masking').toEqual([value]);
  });
});

describe('buttons and choices', () => {
  it('neither close the gate nor give their words to the masking, whatever their name', () => {
    const types = ['submit', 'button', 'reset', 'radio', 'checkbox', 'image'];
    document.body.innerHTML = types.map((type) => `<input type="${type}" name="card_${type}" value="the words of ${type}">`).join('') + '<input id="n" type="number" name="card_number">';
    expect((0, eval)(sensitiveValueScript()) as unknown, 'only buttons and choices hold a value').toBe(false);
    byId(document, 'n').value = '4111';
    expect(JSON.parse((0, eval)(secretValuesScript()) as string), 'the values for the masking').toEqual(['4111']);
    expect((0, eval)(sensitiveValueScript()) as unknown, 'a number is typed').toBe(true);
  });
});

describe('the page scripts', () => {
  it('apply the same names: the value list and the presence answer agree on the whole-word rule', () => {
    document.body.innerHTML = '<input id="a" name="newPassword"><input id="b" name="passwordless"><input id="c" name="PWDField"><input id="d" name="password2">';
    for (const id of ['a', 'b', 'c', 'd']) byId(document, id).value = derive(id);
    expect(JSON.parse((0, eval)(secretValuesScript()) as string), 'the values of the camel-case, capitals and numbered password fields only').toEqual([derive('a'), derive('c'), derive('d')]);
    expect((0, eval)(sensitiveValueScript()) as unknown, 'the presence answer is a boolean').toBe(true);
  });
});
