import { describe, expect, it } from 'vitest';
import { FakeCdp, PATTERN_WORKER, sampleDescribeNode, samplePageTree } from './fakeCdp';
import { PageSession, UserMustType } from './PageSession';
import { NotMasked } from './patternMatch';
import { StaleRefError } from './tables';

function session(cdp = new FakeCdp(), cookies: { value: string }[] = []) {
  cdp
    .on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression']);
      if (expression === 'location.href') return { result: { value: 'https://app.example/page' } };
      if (expression.includes('querySelectorAll')) return { result: { value: JSON.stringify(['hunter2']) } };
      return { result: { value: 'ok' } };
    })
    .on('Accessibility.getFullAXTree', samplePageTree())
    .on('DOM.describeNode', sampleDescribeNode);
  return { cdp, page: new PageSession({ transport: cdp, cookies: async () => cookies, patternWorker: PATTERN_WORKER }) };
}

describe('read_page', () => {
  it('lists the tree with refs and shows no value for a password field', async () => {
    const { page } = session();
    await page.attach();
    const text = await page.readPage({});
    expect(text, 'heading and button').toContain('heading "Welcome"');
    expect(text, 'button ref').toMatch(/button "Save" \[ref_\d+\]/);
    expect(text, 'plain field value').toContain('value="Ada"');
    expect(text, 'password value hidden').not.toContain('hunter2');
    expect(text, 'password field still listed').toContain('textbox "Password"');
  });

  it('lists controls only with the interactive filter', async () => {
    const { page } = session();
    await page.attach();
    const text = await page.readPage({ filter: 'interactive' });
    expect(text, 'control').toContain('button "Save"');
    expect(text, 'heading left out').not.toContain('heading');
  });

  it('fails a ref as stale after the main frame navigates', async () => {
    const { cdp, page } = session();
    await page.attach();
    const ref = /button "Save" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    cdp.emit('Page.frameNavigated', { frame: { url: 'https://app.example/next' } });
    await expect(page.readPage({ refId: ref }), 'old ref after navigation').rejects.toBeInstanceOf(StaleRefError);
    cdp.emit('Page.frameNavigated', { frame: { parentId: 'x', url: 'https://ads.example' } });
    const fresh = /button "Save" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    cdp.emit('Page.frameNavigated', { frame: { parentId: 'x', url: 'https://ads.example/2' } });
    await expect(page.readPage({ refId: fresh }), 'a sub-frame navigation keeps refs').resolves.toContain('button');
  });

  it('truncates at a line boundary', async () => {
    const { page } = session();
    await page.attach();
    expect(await page.readPage({ maxChars: 100 }), 'cut output').toMatch(/^[\s\S]{0,200}$/);
  });
});

describe('find', () => {
  it('matches role, name and value literally and says so', async () => {
    const { page } = session();
    await page.attach();
    expect(await page.find('save'), 'name match, case-insensitive').toMatch(/button "Save" \[ref_\d+\]/);
    expect(await page.find('submit the form'), 'no semantic matching').toContain('matching is literal');
  });
});

describe('input', () => {
  it('clicks the center of a ref after scrolling it into view', async () => {
    const { cdp, page } = session();
    cdp.on('DOM.getContentQuads', { quads: [[10, 10, 30, 10, 30, 20, 10, 20]] });
    await page.attach();
    const ref = /button "Save" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    await page.click({ ref });
    expect(cdp.callsTo('DOM.scrollIntoViewIfNeeded').length, 'scrolled first').toBe(1);
    const pressed = cdp.callsTo('Input.dispatchMouseEvent').find((params) => params['type'] === 'mousePressed');
    expect(pressed, 'pressed at the center').toMatchObject({ x: 20, y: 15, button: 'left', clickCount: 1 });
  });

  it('moves the pointer without a button before the first press, and presses as often as asked', async () => {
    const { cdp, page } = session();
    await page.click({ coordinate: [3, 4], count: 2, modifiers: 'shift' });
    const at = { x: 3, y: 4, modifiers: 8 };
    expect(cdp.callsTo('Input.dispatchMouseEvent'), 'the events of a double click').toEqual([
      { type: 'mouseMoved', ...at },
      { type: 'mousePressed', ...at, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 },
      { type: 'mousePressed', ...at, button: 'left', clickCount: 2 },
      { type: 'mouseReleased', ...at, button: 'left', clickCount: 2 },
    ]);
  });

  it('refuses typing into a sensitive field and form input on one', async () => {
    const { cdp, page } = session();
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression']);
      if (expression === 'location.href') return { result: { value: 'https://app.example/' } };
      if (expression.includes('querySelectorAll')) return { result: { value: '[]' } };
      return { result: { value: JSON.stringify({ type: 'password', value: '', editable: true }) } };
    });
    await page.attach();
    await expect(page.type('secret'), 'type into password').rejects.toBeInstanceOf(UserMustType);
    expect(cdp.callsTo('Input.insertText').length, 'nothing was typed').toBe(0);
    const ref = /textbox "Password" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    await expect(page.formInput(ref, 'x'), 'form input on password').rejects.toThrow('the user must type this');
    cdp.on('DOM.describeNode', () => { throw new Error('Could not find node with given id'); });
    await expect(page.formInput(ref, 'x'), 'form input on a node that cannot be read').rejects.toThrow('Could not find node');
    expect(cdp.callsTo('Runtime.callFunctionOn'), 'no field was set').toEqual([]);
  });

  it('sets a choice whose name holds a sensitive word', async () => {
    const { cdp, page } = session();
    await page.attach();
    const ref = /button "Save" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    cdp.on('DOM.describeNode', { node: { nodeName: 'INPUT', attributes: ['type', 'radio', 'name', 'card_type'] } }).on('DOM.resolveNode', { object: { objectId: 'o1' } }).on('Runtime.callFunctionOn', { result: { value: 'ok' } });
    expect(await page.formInput(ref, true), 'a radio button, which holds no secret').toBe(`Set ${ref}`);
    cdp.on('DOM.describeNode', { node: { nodeName: 'TEXTAREA', attributes: ['type', 'radio', 'name', 'card_note'] } });
    await expect(page.formInput(ref, 'x'), 'a text area that has the attribute').rejects.toBeInstanceOf(UserMustType);
  });

  it('types with insertText and falls back to key events when the field value does not change', async () => {
    const { cdp, page } = session();
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => {
      if (String(params['expression']) === 'location.href') return { result: { value: 'https://app.example/' } };
      return { result: { value: JSON.stringify({ type: 'text', value: 'same', editable: true }) } };
    });
    await page.attach();
    await page.type('ab');
    expect(cdp.callsTo('Input.insertText'), 'insert text first').toEqual([{ text: 'ab' }]);
    expect(cdp.callsTo('Input.dispatchKeyEvent').map((params) => params['text']), 'key events as fallback').toEqual(['a', 'b']);
  });

  it('sets a field through the native value setter', async () => {
    const { cdp, page } = session();
    cdp.on('DOM.resolveNode', { object: { objectId: 'o1' } }).on('Runtime.callFunctionOn', { result: { value: 'ok' } });
    await page.attach();
    const ref = /textbox "Name"[^\n]*\[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    await page.formInput(ref, 'Grace');
    expect(String(cdp.callsTo('Runtime.callFunctionOn')[0]?.['functionDeclaration']), 'setter and events').toMatch(/getOwnPropertyDescriptor[\s\S]*dispatchEvent\(new Event\('input'/);
  });
});

describe('screenshot', () => {
  it('captures the viewport at CSS pixels and states the frame size', async () => {
    const { cdp, page } = session();
    cdp.on('Page.getLayoutMetrics', { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }).on('Page.captureScreenshot', { data: 'AAAA' });
    await page.attach();
    const shot = await page.screenshot({ scale: 0.5 });
    expect(cdp.callsTo('Page.captureScreenshot')[0], 'clip at scale').toMatchObject({ clip: { x: 0, y: 0, width: 800, height: 600, scale: 0.5 } });
    expect(shot, 'returned size shrinks, frame stays').toMatchObject({ width: 400, height: 300, frame: { width: 800, height: 600 } });
  });
});

describe('scripts and secrets', () => {
  /** Every script of the page throws; the one that reads the sensitive fields gives a value. */
  const throwing = (cdp: FakeCdp, description: string) =>
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) =>
      String(params['expression']).includes('querySelectorAll') ? { result: { value: JSON.stringify(['hunter2']) } } : { exceptionDetails: { text: 'boom', exception: { description } } });

  it('masks cookie values and the values of sensitive fields in a script result', async () => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'cookievalue123' }]);
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression']);
      if (expression === 'location.href') return { result: { value: 'https://app.example/' } };
      if (expression.includes('querySelectorAll')) return { result: { value: JSON.stringify(['hunter2']) } };
      return { result: { value: 'cookie=cookievalue123 password=hunter2 name=Ada' } };
    });
    await page.attach();
    const text = await page.evaluate('document.cookie');
    expect(text, 'cookie and password masked, rest kept').toBe('cookie=[cookie] password=[sensitive field] name=Ada');
  });

  it('passes the sensitive field names as data, so a name with a slash or a quote cannot break the lookup', async () => {
    const cdp = new FakeCdp();
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression']);
      if (expression === 'location.href') return { result: { value: 'https://app.example/' } };
      if (expression.includes('querySelectorAll')) return { result: { value: JSON.stringify(['s3cret']) } };
      return { result: { value: 'value s3cret' } };
    });
    const page = new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER, sensitiveNames: ['Pay/ment', `it's`] });
    await page.attach();
    expect(await page.maskSecrets('value s3cret'), 'field value masked').toBe('value [sensitive field]');
    const lookup = String(cdp.callsTo('Runtime.evaluate').map((call) => (call as { expression: string }).expression).find((expression) => expression.includes('querySelectorAll')));
    expect(lookup, 'names as a JSON array').toContain(`["pay/ment","it's"]`);
    expect(lookup, 'no regex literal built from the names').not.toContain('/pay/ment');
  });

  it('runs the script with replMode and surfaces an exception as an error', async () => {
    const { cdp, page } = session();
    await page.attach();
    throwing(cdp, 'ReferenceError: x');
    await expect(page.evaluate('x'), 'exception').rejects.toThrow('ReferenceError: x');
    expect(cdp.callsTo('Runtime.evaluate').find((params) => params['expression'] === 'x'), 'replMode and awaitPromise').toMatchObject({ replMode: true, awaitPromise: true, returnByValue: true });
  });

  it('masks and bounds the text of an exception as it masks a result', async () => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'cookievalue123' }]);
    await page.attach();
    throwing(cdp, `Error: cookie=cookievalue123 password=hunter2\n${'at line '.repeat(5_000)}`);
    const failure = String(await page.evaluate('throw new Error(document.cookie)').catch((error: unknown) => error));
    expect(failure, 'the values are masked and the rest is kept').toContain('Error: cookie=[cookie] password=[sensitive field]\nat line');
    expect(failure.length, 'the length of a long text').toBeLessThan(10_100);
  });

  it('masks the text of an exception before it cuts it', async () => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'private-part<secret-tail' }]);
    await page.attach();
    throwing(cdp, `${'x'.repeat(9_980)} private-part<secret-tail ${'tail '.repeat(100)}`);
    const failure = String(await page.evaluate('throw new Error(document.cookie)').catch((error: unknown) => error));
    expect(failure, 'the cookie at the cut').toContain('xx [cookie] ');
    expect(failure, 'the first part of the cookie').not.toContain('private-part');
  });

  it.each([
    ['a page that goes away before the masking', () => { throw new Error('Inspected target navigated or closed'); }],
    ['a page whose script fails', () => ({ exceptionDetails: { text: 'boom' } })],
  ])('gives no text when the fields cannot be read: %s', async (_label, fields) => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'cookievalue123' }]);
    await page.attach();
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => (String(params['expression']).includes('querySelectorAll') ? fields() : { result: { value: 'password=hunter2' } }));
    for (const [tool, run] of [['a script', () => page.evaluate('x')], ['the text', () => page.pageText()], ['the tree', () => page.readPage({})], ['a search', () => page.find('save')], ['the console', () => page.readConsole({})]] as const) {
      const failure = await run().catch((error: unknown) => error);
      expect(failure, `${tool}: the error`).toBeInstanceOf(NotMasked);
      expect(String(failure), `${tool}: the words for the agent`).toMatch(/sensitive fields could not be read; ask again when the page has loaded$/);
    }
  });

  it('masks cookie values and the values of the fields in the page text, in the tree and in a search', async () => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'cookievalue123' }]);
    await page.attach();
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => ({ result: { value: String(params['expression']).includes('querySelectorAll') ? JSON.stringify(['hunter2']) : 'signed in as cookievalue123 with hunter2' } }));
    cdp.on('Accessibility.getFullAXTree', {
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Sample' }, childIds: ['2', '3'], backendDOMNodeId: 1 },
        { nodeId: '2', parentId: '1', role: { value: 'heading' }, name: { value: 'Session cookievalue123' }, backendDOMNodeId: 2 },
        { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'Note' }, value: { value: 'my hunter2' }, backendDOMNodeId: 4 },
      ],
    });
    expect(await page.pageText(), 'the page text').toBe('signed in as [cookie] with [sensitive field]');
    const tree = await page.readPage({});
    expect(tree, 'a name in the tree').toContain('heading "Session [cookie]"');
    expect(tree, 'a value in the tree').toContain('value="my [sensitive field]"');
    for (const query of ['cookievalue123', 'cookievalue1', 'hunter2', 'hunt']) expect(await page.find(query), `a search for ${query}`).toContain('No elements match');
    expect(await page.find('session'), 'a search for the words beside a value').toContain('heading "Session [cookie]"');
  });

  it('reads the fields apart from the scripts of the page, which can change what the scan calls', async () => {
    const { cdp, page } = session();
    await page.attach();
    // The world of the page defines `Array.prototype.toJSON`, as old libraries do: a list comes back as a string in a string.
    cdp.on('Runtime.evaluate', (params: Record<string, unknown>) => {
      const list = JSON.stringify(['hunter2']);
      if (String(params['expression']).includes('querySelectorAll')) return { result: { value: params['contextId'] === undefined ? JSON.stringify(list) : list } };
      return { result: { value: 'signed in with hunter2' } };
    });
    expect(await page.pageText(), 'the page text').toBe('signed in with [sensitive field]');
    expect(await page.readPage({}), 'the tree').toContain('button "Save"');
    expect(await page.find('save'), 'a search').toContain('button "Save"');
  });

  it('shows no value of a field that cannot be read', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.on('DOM.describeNode', () => { throw new Error('Could not find node with given id'); });
    const tree = await page.readPage({});
    expect(tree, 'the field').toContain('textbox "Name" [');
    expect(tree, 'its value').not.toContain('Ada');
  });
});

describe('console, network and dialogs', () => {
  it('omits request URL credentials from agent network results', async () => {
    const { cdp, page } = session();
    await page.attach();
    const url = new URL('https://app.example/api?page=1');
    url.username = ['account', 'fixture'].join('-');
    url.password = ['private', 'fixture'].join('-');
    cdp.emit('Network.requestWillBeSent', { requestId: 'authenticated', request: { url: url.href, method: 'GET' } });
    const network = page.readNetwork({});
    expect(network).toContain('GET https://app.example/api?page=1');
    expect(network).not.toContain(url.username);
    expect(network).not.toContain(url.password);
    await page.detach();
  });

  it('keeps console messages of the current domain, redacts network URLs and clears the network buffer on another domain', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    cdp.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'bad thing' }], timestamp: 1, executionContextId: 1 });
    cdp.emit('Network.requestWillBeSent', { requestId: '1', request: { url: 'https://app.example/api?token=abc&q=1', method: 'GET' } });
    cdp.emit('Network.responseReceived', { requestId: '1', response: { status: 200 } });
    expect(await page.readConsole({}), 'console text').toContain('[error] bad thing');
    expect(await page.readConsole({ onlyErrors: true, pattern: 'nothing' }), 'filter').not.toContain('bad thing');
    const network = page.readNetwork({});
    expect(network, 'status shown').toContain('GET https://app.example/api?token=REDACTED&q=1 200');
    expect(network, 'secret hidden').not.toContain('abc');
    cdp.emit('Page.frameNavigated', { frame: { url: 'https://other.example/' } });
    expect(page.readNetwork({}), 'cleared after another domain').not.toContain('app.example/api');
    expect(await page.readConsole({}), 'console of the old domain not shown').not.toContain('bad thing');
  });

  it('bounds what a page puts into a request', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Network.requestWillBeSent', { requestId: '1', request: { url: `https://app.example/a?q=${'x'.repeat(1_000_000)}`, method: 'M'.repeat(1_000_000) } });
    const network = page.readNetwork({});
    expect(network, 'the start of the method and of the address').toMatch(/\nM{40} https:\/\/app\.example\/a\?q=x+\[cut\] pending$/);
    expect(network.length, 'the length of the answer').toBeLessThan(4_500);
  });

  it('gives the newest requests that fit, and says how many', async () => {
    const { cdp, page } = session();
    await page.attach();
    for (let i = 0; i < 100; i++) cdp.emit('Network.requestWillBeSent', { requestId: `${i}`, request: { url: `https://app.example/${i}?q=${'x'.repeat(1_000)}`, method: 'GET' } });
    const network = page.readNetwork({ clear: true });
    expect(network, 'the newest request').toContain('GET https://app.example/99?q=');
    expect(network, 'an old request').not.toContain('app.example/9?q=');
    const shown = network.split('\n').length - 1;
    expect(shown, 'as many as fit into 50,000 characters').toBe(47);
    expect(network, 'the number of requests that the answer holds').toContain(`, the newest ${shown} are shown.\n`);
    expect(network.length, 'the length of the answer').toBeLessThanOrEqual(50_000);
  });

  it('keeps a ring buffer of 1000 entries', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    for (let i = 0; i < 1200; i++) cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: `m${i}` }], executionContextId: 1 });
    const all = await page.readConsole({ limit: 1000 });
    expect(all, 'oldest dropped').not.toContain('m0\n');
    expect(all, 'newest kept').toContain('m1199');
  });

  it('stores five million characters: older messages go first, and a message that is longer than that goes as a whole, without its length', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    const log = (value: string) => cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value }], executionContextId: 1 });
    log('first');
    log(`second ${'x'.repeat(3_000_000)}`);
    log('third');
    expect(await page.readConsole({}), 'below the limit').toMatch(/first[^]*second[^]*third/);
    log(`fourth ${'y'.repeat(3_000_000)}`);
    const after = await page.readConsole({});
    expect(after, 'the newest messages within the limit').toMatch(/third[^]*fourth/);
    expect(after, 'the oldest messages').not.toMatch(/first|second/);
    log(`fifth ${'z'.repeat(5_000_000)}`);
    expect(await page.readConsole({}), 'the others stay, and the long one leaves a note').toMatch(/third[^]*fourth[^]*\[log\] \[left out; the message has more than 5000000 characters\]$/);
    cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1, exception: { description: `sixth ${'e'.repeat(5_000_000)}` } } });
    expect(await page.readConsole({ onlyErrors: true }), 'a long exception').toMatch(/\[error\] \[left out; the message has more than 5000000 characters\]$/);
  });

  it('filters by a pattern, clears what it has read and keeps the messages that arrive in the meantime', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    const log = (value: string) => cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value }], executionContextId: 1 });
    log('Request 17 failed');
    log('request seventeen');
    const reading = page.readConsole({ pattern: String.raw`request \d+`, clear: true });
    log('request 18');
    const shown = await reading;
    expect(shown, 'the message that matches, in any case').toContain('Request 17 failed');
    expect(shown, 'the message that does not match').not.toContain('seventeen');
    const after = await page.readConsole({});
    expect(after, 'the message that came while the pattern ran').toContain('request 18');
    expect(after, 'the cleared messages').not.toContain('eventeen');
  });

  it('matches and counts the masked messages, so that no pattern tells what a masked value holds', async () => {
    const { cdp, page } = session(new FakeCdp(), [{ value: 'sid-9f8e7d6c' }]);
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    for (const value of ['login pw=hunter2 session=sid-9f8e7d6c', 'other']) cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value }], executionContextId: 1 });
    for (const pattern of ['session=s', 'session=[a-z]', 'sid-9f8e7d6c', 'pw=h', '^login pw=.{7} ']) {
      const answer = await page.readConsole({ pattern });
      expect(answer, `the count for ${pattern}`).toMatch(/; 0 match\.\n$/);
    }
    expect(await page.readConsole({ pattern: 'login' }), 'a pattern for the words beside a value').toMatch(/; 1 match\.\n\[log\] login pw=\[sensitive field\] session=\[cookie\]$/);
    expect(await page.readConsole({ limit: 1 }), 'the count without a pattern: every message').toMatch(/; 2 match\.\n\[log\] other$/);
  });

  it('clears what it has read only when the answer has been taken', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'first' }], executionContextId: 1 });
    await expect(page.readConsole({ clear: true }, () => { throw new Error('observation is off'); }), 'an answer that nobody takes').rejects.toThrow('observation is off');
    cdp.on('Runtime.evaluate', { result: { value: null } });
    await expect(page.readConsole({ clear: true }), 'an answer that cannot be masked').rejects.toThrow(NotMasked);
    cdp.on('Runtime.evaluate', { result: { value: '[]' } });
    expect(await page.readConsole({ clear: true }, (answer) => `label ${answer}`), 'the answer as it was taken').toMatch(/^label [^]*first$/);
    expect(await page.readConsole({}), 'after an answer that was taken').not.toContain('first');
  });

  it('gives the newest messages that fit and says how many, also when it clears the store', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    for (let i = 0; i < 100; i++) cdp.emit('Runtime.consoleAPICalled', { type: i === 99 ? 'error' : 'log', args: [{ value: `message ${i} ${'x'.repeat(1_000)}` }], executionContextId: 1 });
    const answer = await page.readConsole({ clear: true });
    expect(answer, 'the newest message, an error').toContain('[error] message 99 ');
    expect(answer, 'an old message').not.toContain('message 9 ');
    const shown = answer.split('\n').length - 1;
    expect(shown, 'as many as fit into 50,000 characters').toBe(48);
    expect(answer, 'the count, and the number of messages that the answer holds').toContain(`; 100 match, the newest ${shown} are shown.\n`);
    expect(answer.length, 'the length of the answer').toBeLessThanOrEqual(50_000);
    expect(await page.readConsole({}), 'the store after the answer').toMatch(/; 0 match\.\n$/);
  });

  it('masks only the messages that it is asked for, unless a pattern has to look at all', async () => {
    const counting = new URL(`data:text/javascript,${encodeURIComponent("import { parentPort, workerData } from 'node:worker_threads'; const { kind, texts } = workerData; parentPort.postMessage(texts.map(() => (kind === 'match' ? true : `one of ${texts.length} masked`)));")}`);
    const cdp = new FakeCdp().on('Runtime.evaluate', { result: { value: JSON.stringify(['hunter2']) } });
    const page = new PageSession({ transport: cdp, patternWorker: counting });
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    for (let i = 0; i < 9; i++) cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: `m${i}` }], executionContextId: 1 });
    expect(await page.readConsole({ limit: 2 }), 'two messages').toMatch(/\n\[log\] one of 2 masked\n\[log\] one of 2 masked$/);
    expect(await page.readConsole({ limit: 1, pattern: 'm' }), 'one message and a pattern').toMatch(/\n\[log\] one of 9 masked$/);
  });

  it('refuses a pattern where no worker can run it', async () => {
    const page = new PageSession({ transport: new FakeCdp() });
    await expect(page.readConsole({ pattern: 'x' }), 'a pattern without a worker').rejects.toThrow(/leave the pattern out/);
  });

  it.each(['console', 'exception'])('masks complete values before cutting a long %s message', async (kind) => {
    const cookie = 'private-part<secret-tail';
    const field = 'sensitive-part,field-tail';
    const { cdp, page } = session(new FakeCdp(), [{ value: cookie }]);
    await page.attach();
    cdp.on('Runtime.evaluate', { result: { value: JSON.stringify([field]) } });
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true } } });
    for (const value of [cookie, field]) {
      const text = `${'x'.repeat(9980)} ${value} ${'tail '.repeat(100)}`;
      if (kind === 'console') cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: text }], executionContextId: 1 });
      else cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1, exception: { description: text } } });
    }
    const shown = await page.readConsole({});
    expect(shown, 'complete cookie is masked before the message is cut').toContain('[cookie]');
    expect(shown, 'complete sensitive field is masked before the message is cut').toContain('[sensitive field]');
    expect(shown, 'cookie prefix is absent').not.toContain('private-part');
    expect(shown, 'field prefix is absent').not.toContain('sensitive-part');
    expect(shown, 'long messages retain a cut notice').toContain('[cut;');
    expect(shown.length, 'returned messages stay bounded').toBeLessThan(21_000);
  });

  it('keeps the start of a long message, cut before a value that would be split', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    const text = `${'word '.repeat(1998)}token=${'s'.repeat(100)}`;
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: text }], executionContextId: 1 });
    cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1, exception: { description: 'e'.repeat(20_000) } } });
    const shown = await page.readConsole({});
    expect(shown, 'the start of the message and its length').toContain(`word word [cut; the message has ${text.length} characters]`);
    expect(shown, 'the first part of the value at the cut').not.toContain('token=');
    expect(shown, 'an exception text without a delimiter').toContain('[error] [cut; the message has 20000 characters]');
  });

  it('leaves out messages and exceptions of isolated worlds, such as content scripts, and of worlds it was not told about', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Runtime.executionContextCreated', { context: { id: 1, name: '', auxData: { isDefault: true, type: 'default', frameId: 'main' } } });
    cdp.emit('Runtime.executionContextCreated', { context: { id: 2, name: 'Agide Test Extension', auxData: { isDefault: false, type: 'isolated', frameId: 'main' } } });
    cdp.emit('Runtime.executionContextCreated', { context: { id: 3, name: '', auxData: { isDefault: true, type: 'default', frameId: 'child' } } });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'page line' }], executionContextId: 1 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'content script line' }], executionContextId: 2 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'frame line' }], executionContextId: 3 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'unknown world line' }], executionContextId: 9 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'line without a world' }] });
    cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'x', executionContextId: 2, exception: { description: 'content script exception' } } });
    cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'x', executionContextId: 1, exception: { description: 'page exception' } } });
    const shown = await page.readConsole({});
    expect(shown, 'the page world line').toContain('page line');
    expect(shown, 'the default world of a frame').toContain('frame line');
    expect(shown, 'the page exception').toContain('page exception');
    for (const hidden of ['content script line', 'content script exception', 'unknown world line', 'line without a world']) expect(shown, `left out: ${hidden}`).not.toContain(hidden);

    cdp.emit('Runtime.executionContextDestroyed', { executionContextId: 3 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'after the destroy' }], executionContextId: 3 });
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'main world still open' }], executionContextId: 1 });
    expect(await page.readConsole({}), 'a world that was destroyed is not the page').not.toContain('after the destroy');
    expect(await page.readConsole({}), 'the destroy of one world leaves the others').toContain('main world still open');
    cdp.emit('Runtime.executionContextsCleared');
    cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'after the clear' }], executionContextId: 1 });
    expect(await page.readConsole({}), 'a world that was cleared is not the page').not.toContain('after the clear');
  });

  it('refuses tools while a dialog is open and keeps its text, which nothing can mask then', async () => {
    const { cdp, page } = session();
    await page.attach();
    cdp.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete everything?' });
    await expect(page.pageText(), 'tool during dialog').rejects.toThrow(/^a confirm dialog is open; the user must answer it$/);
    cdp.emit('Page.javascriptDialogClosed');
    await expect(page.pageText(), 'after the dialog closed').resolves.toBeDefined();
  });
});

describe('navigation', () => {
  it('waits for the load event and reports the final URL, or the error text', async () => {
    const { cdp, page } = session();
    cdp.on('Page.navigate', () => {
      setTimeout(() => cdp.emit('Page.loadEventFired'), 5);
      return {};
    });
    cdp.on('Runtime.evaluate', () => ({ result: { value: JSON.stringify({ url: 'https://app.example/next', title: 'Next' }) } }));
    await page.attach();
    expect(await page.navigate('https://app.example/next'), 'loaded').toEqual({ url: 'https://app.example/next', title: 'Next' });
    cdp.on('Page.navigate', { errorText: 'net::ERR_NAME_NOT_RESOLVED' });
    expect((await page.navigate('https://nope.invalid/')).error, 'error text').toBe('net::ERR_NAME_NOT_RESOLVED');
  });
});

describe('a call that ended sends nothing more to the page', () => {
  /** Runs `work` with a signal that aborts while the `nth` command `method` is on its way, and returns the input events after it. */
  const until = async (method: string, nth: number, work: (page: PageSession, signal: AbortSignal) => Promise<unknown>, answer: unknown = {}) => {
    const { cdp, page } = session();
    await page.attach();
    await page.readPage({});
    cdp.on('DOM.getContentQuads', { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }).on('DOM.resolveNode', { object: { objectId: 'o' } }).on('Runtime.callFunctionOn', { result: { value: 'ok' } });
    const controller = new AbortController();
    let seen = 0;
    cdp.on(method, () => {
      seen += 1;
      if (seen === nth) controller.abort(new Error('ended'));
      return answer;
    });
    cdp.calls.length = 0;
    const result = await work(page, controller.signal).then(() => 'done', (error: Error) => error.message);
    const input = cdp.calls.filter((call) => call.method.startsWith('Input.')).map((call) => call.params);
    return { cdp, result, types: input.map((params) => params['type'] ?? 'insertText'), input };
  };
  const quads = { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
  const focused = { result: { value: JSON.stringify({ type: 'text', value: '', editable: true }) } };

  it('sends no input at all for a call that has ended before', async () => {
    const { cdp, page } = session();
    const ended = AbortSignal.abort(new Error('ended'));
    const runs = [page.click({ coordinate: [1, 1] }, ended), page.hover({ coordinate: [1, 1] }, ended), page.drag([1, 1], [2, 2], ended), page.key('Enter', 1, ended)];
    expect((await Promise.allSettled(runs)).map((run) => run.status), 'each is refused').toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
    expect(cdp.methods().filter((method) => method.startsWith('Input.')), 'no press and no release').toEqual([]);
  });

  it('releases a pressed button and starts no further click', async () => {
    const { result, types } = await until('Input.dispatchMouseEvent', 2, (page, signal) => page.click({ coordinate: [1, 1], count: 3 }, signal));
    expect(types, 'the press that was sent has its release, and no second press follows').toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(result, 'the click ends with the reason of the signal').toBe('ended');
  });

  it('releases a pressed key and stops the repeats', async () => {
    const { result, types } = await until('Input.dispatchKeyEvent', 3, (page, signal) => page.key('Delete', 50, signal));
    expect(types, 'the second press has its release, and no third press follows').toEqual(['rawKeyDown', 'keyUp', 'rawKeyDown', 'keyUp']);
    expect(result, 'the repeats end with the reason of the signal').toBe('ended');
  });

  it('releases a button or a key whose press the page did not answer', async () => {
    const { cdp, page } = session();
    cdp.on('Input.dispatchMouseEvent', (params: Record<string, unknown>) => (params['type'] === 'mousePressed' ? Promise.reject(new Error('no answer')) : {}));
    await expect(page.click({ coordinate: [1, 1] }), 'the failure of the press').rejects.toThrow('no answer');
    expect(cdp.callsTo('Input.dispatchMouseEvent').at(-1), 'the release follows').toMatchObject({ type: 'mouseReleased' });
  });

  it('releases an ended drag outside the viewport, before and after the move', async () => {
    const drag = (page: PageSession, signal: AbortSignal) => page.drag([1, 2], [30, 40], signal);
    const pressed = await until('Input.dispatchMouseEvent', 1, drag);
    expect(pressed.types, 'no move after the end').toEqual(['mousePressed', 'mouseReleased']);
    expect(pressed.input.at(-1), 'released outside the viewport').toMatchObject({ x: -1, y: -1 });
    const moved = await until('Input.dispatchMouseEvent', 2, drag);
    expect(moved.types, 'the move was on its way').toEqual(['mousePressed', 'mouseMoved', 'mouseReleased']);
    expect(moved.input.at(-1), 'nothing is dropped on the target').toMatchObject({ x: -1, y: -1 });
    expect(moved.result, 'the drag ends with the reason of the signal').toBe('ended');
    const whole = await until('Input.dispatchMouseEvent', 9, drag);
    expect(whole.input.at(-1), 'a drag that runs to its end drops on the target').toMatchObject({ type: 'mouseReleased', x: 30, y: 40 });
  });

  it('sends no event when the call ends while the page is read for it', async () => {
    const click = await until('DOM.getContentQuads', 1, (page, signal) => page.click({ ref: 'ref_3' }, signal), quads);
    const hover = await until('DOM.getContentQuads', 1, (page, signal) => page.hover({ ref: 'ref_3' }, signal), quads);
    const scroll = await until('Page.getLayoutMetrics', 1, (page, signal) => page.scroll({ direction: 'down' }, signal));
    const type = await until('Runtime.evaluate', 1, (page, signal) => page.type('abc', signal), focused);
    expect([click.types, hover.types, scroll.types, type.types], 'click, hover, scroll and type').toEqual([[], [], [], []]);
    expect([click.result, hover.result, scroll.result, type.result], 'each ends with the reason of the signal').toEqual(['ended', 'ended', 'ended', 'ended']);
  });

  it('stops the typed characters, sets no field and draws no highlight after the end', async () => {
    const { cdp, page } = session();
    // The value of the focused field never changes, so the text goes character by character.
    cdp.on('Runtime.evaluate', focused);
    const controller = new AbortController();
    cdp.on('Input.dispatchKeyEvent', () => {
      if (cdp.callsTo('Input.dispatchKeyEvent').length === 2) controller.abort(new Error('ended'));
      return {};
    });
    await expect(page.type('abcdef', controller.signal), 'typing').rejects.toThrow('ended');
    expect(cdp.callsTo('Input.dispatchKeyEvent').map((params) => params['text']), 'the characters sent').toEqual(['a', 'b']);
    const field = await until('DOM.resolveNode', 1, (other, signal) => other.formInput('ref_4', 'x', signal), { object: { objectId: 'o' } });
    expect(field.cdp.callsTo('Runtime.callFunctionOn'), 'the field is not set').toEqual([]);
    const drawn = await until('Overlay.enable', 1, (other, signal) => other.highlight({ ref: 'ref_3' }, signal));
    const rect = await until('Overlay.enable', 1, (other, signal) => other.highlight({ rect: { x: 0, y: 0, width: 1, height: 1 } }, signal));
    expect([...drawn.cdp.callsTo('Overlay.highlightNode'), ...rect.cdp.callsTo('Overlay.highlightRect')], 'no highlight is drawn').toEqual([]);
  });
});

it('keeps the first error when the release also fails', async () => {
  const { page, cdp } = session();
  cdp.on('Input.dispatchKeyEvent', (event: Record<string, unknown>) => { throw new Error(event['type'] === 'keyUp' ? 'release failed' : 'press failed'); });
  await expect(page.key('Enter', 1)).rejects.toThrow('press failed');
});

it('waits for release cleanup before another drag and cancels a queued input', async () => {
  const { page, cdp } = session();
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  let first = true;
  cdp.on('Input.dispatchMouseEvent', (event: Record<string, unknown>) => {
    if (event['type'] === 'mousePressed' && first) {
      first = false; entered(); return new Promise<void>((resolve) => { release = resolve; });
    }
    return {};
  });
  const controller = new AbortController();
  const a = page.drag([1, 1], [2, 2], controller.signal).catch(() => undefined);
  await ready;
  controller.abort();
  const waiting = new AbortController();
  const cancelled = page.drag([3, 3], [4, 4], waiting.signal).catch(() => 'cancelled');
  const b = page.drag([5, 5], [6, 6]);
  waiting.abort();
  expect(await cancelled).toBe('cancelled');
  expect(cdp.callsTo('Input.dispatchMouseEvent')).toHaveLength(1);
  release();
  await Promise.all([a, b]);
  expect(cdp.callsTo('Input.dispatchMouseEvent').map((event) => [event['type'], event['x']])).toEqual([
    ['mousePressed', 1], ['mouseReleased', -1], ['mousePressed', 5], ['mouseMoved', 6], ['mouseReleased', 6],
  ]);
});

it('names a dialog without waiting for the press that opened it', async () => {
  const { page, cdp } = session();
  await page.attach();
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  cdp.on('Input.dispatchMouseEvent', (event: Record<string, unknown>) => {
    if (event['type'] !== 'mousePressed') return {};
    cdp.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'A message' });
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  });
  const first = page.drag([1, 1], [2, 2]);
  await ready;
  await expect(page.drag([3, 3], [4, 4])).rejects.toThrow(/dialog/);
  cdp.emit('Page.javascriptDialogClosed', {});
  release();
  await first;
});

it('sends no release when cancellation prevented the press', async () => {
  const { page, cdp } = session();
  const controller = new AbortController();
  cdp.on('Input.dispatchMouseEvent', () => { controller.abort(new Error('ended')); return {}; });
  await expect(page.click({ coordinate: [1, 1] }, controller.signal)).rejects.toThrow('ended');
  expect(cdp.callsTo('Input.dispatchMouseEvent').map((event) => event['type'])).toEqual(['mouseMoved']);
});

it.each(['hover', 'scroll'] as const)('queues %s until a drag releases its button', async (action) => {
  const { page, cdp } = session();
  await page.attach();
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  cdp.on('Input.dispatchMouseEvent', (event: Record<string, unknown>) => {
    if (event['type'] !== 'mousePressed') return {};
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  });
  cdp.on('Page.getLayoutMetrics', { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
  const drag = page.drag([1, 1], [2, 2]);
  await ready;
  const other = action === 'hover' ? page.hover({ coordinate: [9, 9] }) : page.scroll({ coordinate: [9, 9], direction: 'down' });
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  expect(cdp.callsTo('Input.dispatchMouseEvent'), 'only the drag press was sent').toHaveLength(1);
  release();
  await Promise.all([drag, other]);
  expect(cdp.callsTo('Input.dispatchMouseEvent').map((event) => event['type'])).toEqual(['mousePressed', 'mouseMoved', 'mouseReleased', action === 'hover' ? 'mouseMoved' : 'mouseWheel']);
});

it('a highlight cleanup that waits for enable cannot hide its replacement', async () => {
  const { page, cdp } = session();
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  const owner = await page.highlight({ rect });
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  cdp.on('Overlay.enable', () => {
    cdp.on('Overlay.enable', {});
    entered();
    return new Promise<void>((resolve) => { release = resolve; });
  });
  const clear = page.highlight(undefined, undefined, owner);
  await ready;
  const replacement = await page.highlight({ rect });
  release();
  await clear;
  await page.highlight(undefined, undefined, owner);
  expect(cdp.callsTo('Overlay.hideHighlight'), 'the replacement is visible').toEqual([]);
  await page.highlight(undefined, undefined, replacement);
  expect(cdp.callsTo('Overlay.hideHighlight'), 'the replacement clears itself').toHaveLength(1);
});

it.each(['names an unknown ref', 'belongs to an ended call', 'is refused by the page'] as const)('a highlight that %s leaves the clear to the one on the page', async (failure) => {
  const { page, cdp } = session();
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  const owner = await page.highlight({ rect });
  if (failure === 'is refused by the page') cdp.on('Overlay.highlightRect', () => Promise.reject(new Error('refused')));
  const second = failure === 'names an unknown ref' ? page.highlight({ ref: 'ref_99' }) : page.highlight({ rect }, failure === 'belongs to an ended call' ? AbortSignal.abort(new Error('ended')) : undefined);
  await expect(second, 'the second highlight').rejects.toThrow();
  await page.highlight(undefined, undefined, owner);
  expect(cdp.callsTo('Overlay.hideHighlight'), 'the first highlight is cleared').toHaveLength(1);
});

it('a refused highlight leaves the clear to a later one', async () => {
  const { page, cdp } = session();
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  let refuse!: (error: Error) => void;
  let entered!: () => void;
  const drawing = new Promise<void>((resolve) => { entered = resolve; });
  cdp.on('Overlay.highlightRect', () => {
    cdp.on('Overlay.highlightRect', {});
    entered();
    return new Promise<void>((_resolve, reject) => { refuse = reject; });
  });
  const refused = page.highlight({ rect }).catch((error: Error) => error.message);
  await drawing;
  const owner = await page.highlight({ rect });
  refuse(new Error('refused'));
  expect(await refused, 'the first draw').toBe('refused');
  await page.highlight(undefined, undefined, owner);
  expect(cdp.callsTo('Overlay.hideHighlight'), 'the later highlight is cleared').toHaveLength(1);
});
