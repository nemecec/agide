import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FakeCdp, PATTERN_WORKER } from './fakeCdp';
import { PageSession } from './PageSession';

const derive = (label: string, length: number): string => createHash('sha256').update(label).digest('hex').slice(0, length);

const node = (nodeId: string, role: string, name: string, extra: Record<string, unknown> = {}) => ({ nodeId, role: { value: role }, name: { value: name }, ...extra });

/** The scripts of the session on a page whose document gives no value of a field. */
const noFields = (params: Record<string, unknown>): unknown => ({ result: { value: String(params['expression']).includes('querySelectorAll') ? '[]' : 'https://app.example/' } });

interface Fields {
  readonly cardValue: string;
  readonly passwordValue: string;
  readonly tokenText: string;
  readonly searchValue: string;
}

/**
 * A page with a name-matched text field, a password input (the tree shows one bullet per character), an element
 * with role textbox marked sensitive by its id (its text is a child node) and an ordinary search field.
 */
function pageWith(fields: Fields): PageSession {
  const tree = {
    nodes: [
      node('1', 'RootWebArea', 'Sample', { childIds: ['2', '3', '4', '5', '6'], backendDOMNodeId: 1 }),
      node('2', 'heading', 'Payment', { parentId: '1', backendDOMNodeId: 2 }),
      node('3', 'textbox', 'Card code', { parentId: '1', backendDOMNodeId: 3, value: { value: fields.cardValue } }),
      node('4', 'textbox', 'Password', { parentId: '1', backendDOMNodeId: 4, value: { value: '•'.repeat(fields.passwordValue.length) } }),
      node('5', 'textbox', 'Token', { parentId: '1', backendDOMNodeId: 5, childIds: ['7'] }),
      node('6', 'searchbox', 'Search', { parentId: '1', backendDOMNodeId: 6, value: { value: fields.searchValue } }),
      node('7', 'StaticText', fields.tokenText, { parentId: '5', backendDOMNodeId: 7 }),
    ],
  };
  const attributes: Record<number, string[]> = {
    3: ['type', 'text', 'name', 'card_cvv'],
    4: ['type', 'password', 'name', 'pw'],
    5: ['id', 'api_token'],
    6: ['type', 'search', 'name', 'q'],
  };
  const cdp = new FakeCdp()
    .on('Runtime.evaluate', noFields)
    .on('Accessibility.getFullAXTree', tree)
    .on('DOM.describeNode', (params: Record<string, unknown>) => ({ node: { nodeName: 'INPUT', attributes: attributes[params['backendNodeId'] as number] ?? [] } }));
  return new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
}

const fields = (label: string, extra: Partial<Fields> = {}): Fields => ({
  cardValue: derive(`${label}-card`, 11),
  passwordValue: derive(`${label}-password`, 13),
  tokenText: derive(`${label}-token`, 17),
  searchValue: 'open invoices',
  ...extra,
});

describe('find and sensitive fields', () => {
  it('does not match on the value of a name-matched field, so a piece of it cannot be confirmed', async () => {
    const f = fields('piece');
    const page = pageWith(f);
    await page.attach();
    for (const query of [f.cardValue, f.cardValue.slice(0, 3), f.cardValue.slice(-2)]) {
      expect(await page.find(query), `a query of ${query.length} characters from the field value`).toContain('No elements match');
    }
  });

  it('does not match on the text of a role textbox element that the page marks sensitive', async () => {
    const f = fields('editable');
    const page = pageWith(f);
    await page.attach();
    expect(await page.find(f.tokenText.slice(0, 4)), 'a piece of the element text').toContain('No elements match');
    expect(await page.find('Token'), 'the element itself is still found by its name').toMatch(/textbox "Token" \[ref_\d+\]/);
  });

  it('does not match on the bullets of a password input, so its length stays hidden', async () => {
    const page = pageWith(fields('length'));
    await page.attach();
    expect(await page.find('•'), 'a bullet').toContain('No elements match');
    expect(await page.find('••••••••••••'), 'as many bullets as the value has characters').toContain('No elements match');
  });

  it('answers the same for two different values of a sensitive field, whatever their length', async () => {
    const short = pageWith(fields('same', { cardValue: derive('short', 5), passwordValue: derive('short-pw', 5), tokenText: derive('short-token', 5) }));
    const long = pageWith(fields('other', { cardValue: derive('long', 40), passwordValue: derive('long-pw', 40), tokenText: derive('long-token', 40) }));
    await short.attach();
    await long.attach();
    for (const query of ['Card', 'Password', 'Token', 'textbox', '•', 'a', '1']) {
      expect((await short.find(query)).length, `answer size for the query ${query}`).toBe((await long.find(query)).length);
    }
    expect(await short.readPage({}), 'read_page of the two pages').toBe(await long.readPage({}));
  });

  it('still matches the value of an ordinary field', async () => {
    const page = pageWith(fields('ordinary'));
    await page.attach();
    expect(await page.find('open invoices'), 'value of the search field').toMatch(/searchbox "Search" \[ref_\d+\]/);
  });

  it('shows neither the value nor the text of a sensitive field in read_page', async () => {
    const f = fields('read');
    const page = pageWith(f);
    await page.attach();
    const text = await page.readPage({});
    for (const hidden of [f.cardValue, f.tokenText, '•']) expect(text, `read_page shows ${hidden.length} characters of a hidden value`).not.toContain(hidden);
    expect(text, 'the ordinary value stays').toContain('value="open invoices"');
    expect(text, 'the fields stay listed').toMatch(/textbox "Token" \[ref_\d+\]/);
  });

  it('shows no text under a sensitive role textbox element when read_page starts at it', async () => {
    const f = fields('from');
    const page = pageWith(f);
    await page.attach();
    const ref = /textbox "Token" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    expect(await page.readPage({ refId: ref }), 'subtree of the element').not.toContain(f.tokenText);
  });
});

interface Region {
  readonly first: string;
  readonly second: string;
  readonly ordinary: string;
}

/**
 * The tree Chromium builds for `<div contenteditable id="api_token">A<div>B</div></div>`: role generic, property
 * editable=richtext, a value with the line break, and StaticText below (the second one inside a generic node).
 * An ordinary contenteditable region sits next to it.
 */
function pageWithRegions(region: Region, marked: { sensitive: boolean } = { sensitive: true }, described: number[] = []): PageSession {
  const editable = { properties: [{ name: 'editable', value: { value: 'richtext' } }] };
  const tree = {
    nodes: [
      node('1', 'RootWebArea', 'Sample', { childIds: ['2', '3', '4'], backendDOMNodeId: 1 }),
      node('2', 'heading', 'Settings', { parentId: '1', backendDOMNodeId: 2 }),
      node('3', 'generic', '', { parentId: '1', backendDOMNodeId: 3, childIds: ['5', '6'], value: { value: `${region.first}\n${region.second}` }, ...editable }),
      node('4', 'generic', '', { parentId: '1', backendDOMNodeId: 4, childIds: ['8'], ...editable }),
      node('5', 'StaticText', region.first, { parentId: '3', backendDOMNodeId: 5 }),
      node('6', 'generic', '', { parentId: '3', backendDOMNodeId: 6, childIds: ['7'], ...editable }),
      node('7', 'StaticText', region.second, { parentId: '6', backendDOMNodeId: 7 }),
      node('8', 'StaticText', region.ordinary, { parentId: '4', backendDOMNodeId: 8 }),
    ],
  };
  const cdp = new FakeCdp()
    .on('Runtime.evaluate', noFields)
    .on('Accessibility.getFullAXTree', tree)
    .on('DOM.describeNode', (params: Record<string, unknown>) => {
      described.push(params['backendNodeId'] as number);
      const id = params['backendNodeId'] === 3 ? (marked.sensitive ? 'api_token' : 'notes') : 'draft';
      return { node: { nodeName: 'DIV', attributes: ['contenteditable', '', 'id', id] } };
    });
  return new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
}

const region = (label: string): Region => ({ first: derive(`${label}-first`, 12), second: derive(`${label}-second`, 14), ordinary: 'meeting notes' });

describe('plain contenteditable regions as Chromium lists them', () => {
  it('does not match on any piece of the text of a sensitive region', async () => {
    const r = region('find');
    const page = pageWithRegions(r);
    await page.attach();
    for (const query of [r.first, r.first.slice(0, 4), r.second, r.second.slice(-3)]) {
      expect(await page.find(query), `a query of ${query.length} characters from the region text`).toContain('No elements match');
    }
    expect(await page.find('StaticText'), 'text nodes of the other region are still found').toMatch(/StaticText "meeting notes" \[ref_\d+\]/);
  });

  it('shows no text of a sensitive region in read_page and keeps the text of an ordinary one', async () => {
    const r = region('read');
    const page = pageWithRegions(r);
    await page.attach();
    const text = await page.readPage({});
    expect(text, 'first line of the region').not.toContain(r.first);
    expect(text, 'second line of the region').not.toContain(r.second);
    expect(text, 'the text nodes below the region are left out, not shown with a replacement').not.toContain('[sensitive field]');
    expect(text, 'the ordinary region').toContain('StaticText "meeting notes"');
    expect(text, 'the rest of the page').toContain('heading "Settings"');
  });

  it('shows the same page for two different texts of a sensitive region', async () => {
    const short = pageWithRegions({ first: derive('short-first', 3), second: derive('short-second', 3), ordinary: 'meeting notes' });
    const long = pageWithRegions({ first: derive('long-first', 40), second: derive('long-second', 40), ordinary: 'meeting notes' });
    await short.attach();
    await long.attach();
    expect(await short.readPage({}), 'read_page of the two pages').toBe(await long.readPage({}));
    expect(await short.find('StaticText'), 'find of the two pages').toBe(await long.find('StaticText'));
  });

  it('shows the text of a region whose attributes do not mark it sensitive', async () => {
    const r = region('plain');
    const page = pageWithRegions(r, { sensitive: false });
    await page.attach();
    expect(await page.readPage({}), 'a region named notes').toContain(`StaticText "${r.first}"`);
    expect(await page.find(r.second.slice(0, 4)), 'find on its text').toMatch(/StaticText/);
  });

  it('looks at the attributes of the top of each region, not at the editable nodes below it', async () => {
    const described: number[] = [];
    const page = pageWithRegions(region('top'), { sensitive: true }, described);
    await page.attach();
    await page.readPage({});
    expect(described.sort(), 'backend nodes whose attributes were read').toEqual([3, 4]);
  });

  it('shows no text of the region when read_page starts at a node below it', async () => {
    const r = region('below');
    const marked = { sensitive: false };
    const page = pageWithRegions(r, marked);
    await page.attach();
    const ref = new RegExp(`StaticText "${r.second}" \\[(ref_\\d+)\\]`).exec(await page.readPage({}))?.[1] ?? '';
    expect(ref, 'a ref was handed out while the region was not marked').not.toBe('');
    marked.sensitive = true;
    expect(await page.readPage({ refId: ref }), 'subtree read from a ref below the region').not.toContain(r.second);
  });
});

/** `<h2 contenteditable id="secret_title">text</h2>`: Chromium keeps the role heading, with the text as the value and as a StaticText child. */
function pageWithHeadingRegion(text: string, sensitive: boolean): PageSession {
  const editable = { properties: [{ name: 'editable', value: { value: 'richtext' } }] };
  const tree = {
    nodes: [
      node('1', 'RootWebArea', 'Sample', { childIds: ['2', '3'], backendDOMNodeId: 1 }),
      node('2', 'heading', 'Edit title', { parentId: '1', backendDOMNodeId: 2, childIds: ['4'], value: { value: text }, ...editable }),
      node('3', 'heading', 'Overview', { parentId: '1', backendDOMNodeId: 3 }),
      node('4', 'StaticText', text, { parentId: '2', backendDOMNodeId: 4 }),
    ],
  };
  const cdp = new FakeCdp()
    .on('Runtime.evaluate', noFields)
    .on('Accessibility.getFullAXTree', tree)
    .on('DOM.describeNode', (params: Record<string, unknown>) => ({
      node: { nodeName: 'H2', attributes: ['contenteditable', '', 'id', params['backendNodeId'] === 2 && sensitive ? 'secret_title' : 'title'] },
    }));
  return new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
}

describe('a contenteditable region whose role gives it a line of its own', () => {
  it('shows neither the value nor the text of a sensitive heading, and keeps its line', async () => {
    const text = derive('heading-text', 16);
    const page = pageWithHeadingRegion(text, true);
    await page.attach();
    const shown = await page.readPage({});
    expect(shown, 'the text of the heading in read_page').not.toContain(text);
    expect(shown, 'the name of the sensitive element is blank too').not.toContain('Edit title');
    expect(shown, 'the line stays, so the element can still be reached').toMatch(/heading \[ref_\d+\]/);
    for (const query of [text, text.slice(0, 5), text.slice(-3)]) {
      expect(await page.find(query), `a query of ${query.length} characters from the heading text`).toContain('No elements match');
    }
  });

  it('shows the value of a heading that the attributes do not mark sensitive', async () => {
    const text = derive('plain-heading', 16);
    const page = pageWithHeadingRegion(text, false);
    await page.attach();
    expect(await page.readPage({}), 'an ordinary editable heading').toContain(text);
    expect(await page.find(text.slice(0, 5)), 'find on its value').toMatch(/heading/);
  });
});

/** A sensitive region of two text pieces, whose text Chromium also computes into the names of other nodes. */
function pageWithReflectedText(first: string, second: string): PageSession {
  const editable = { properties: [{ name: 'editable', value: { value: 'richtext' } }] };
  const tree = {
    nodes: [
      node('1', 'RootWebArea', 'Sample', { childIds: ['2', '3', '4', '7'], backendDOMNodeId: 1 }),
      node('2', 'heading', `Title ${first}`, { parentId: '1', backendDOMNodeId: 2 }),
      node('3', 'button', second, { parentId: '1', backendDOMNodeId: 3 }),
      node('4', 'generic', '', { parentId: '1', backendDOMNodeId: 4, childIds: ['5', '6'], value: { value: `${first}\n${second}` }, ...editable }),
      node('5', 'StaticText', first, { parentId: '4', backendDOMNodeId: 5 }),
      node('6', 'StaticText', second, { parentId: '4', backendDOMNodeId: 6 }),
      node('7', 'searchbox', 'Search', { parentId: '1', backendDOMNodeId: 7, value: { value: `query ${first}` } }),
    ],
  };
  const cdp = new FakeCdp()
    .on('Runtime.evaluate', noFields)
    .on('Accessibility.getFullAXTree', tree)
    .on('DOM.describeNode', (params: Record<string, unknown>) => ({
      node: { nodeName: 'DIV', attributes: ['contenteditable', '', 'id', params['backendNodeId'] === 4 ? 'api_token' : 'plain'] },
    }));
  return new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
}

describe('the text of a sensitive region in another node', () => {
  it('is replaced in read_page and cannot be found, in a heading name, a button label and the value of a search field', async () => {
    const first = derive('reflected-first', 18);
    const second = derive('reflected-second', 15);
    const page = pageWithReflectedText(first, second);
    await page.attach();
    const shown = await page.readPage({});
    expect(shown, 'the first piece in the output of read_page').not.toContain(first);
    expect(shown, 'the second piece in the output of read_page').not.toContain(second);
    expect(shown, 'the rest of the heading name stays').toContain('Title [sensitive field]');
    expect(shown, 'the rest of the value of the search field stays').toContain('query [sensitive field]');
    for (const query of [first, first.slice(0, 5), second, second.slice(-4)]) {
      expect(await page.find(query), `a query of ${query.length} characters from the text`).toContain('No elements match');
    }
  });
});

describe('sensitive fields of other roles than a text field', () => {
  /** A number field and a date field called `name`, and a number field without a name. The parts of the date are number fields too. */
  const pageWithNumbers = (name: string): PageSession => {
    const cdp = new FakeCdp()
      .on('Runtime.evaluate', noFields)
      .on('Accessibility.getFullAXTree', {
        nodes: [
          node('1', 'RootWebArea', 'Sample', { childIds: ['2', '3', '6'], backendDOMNodeId: 1 }),
          node('2', 'spinbutton', 'Code', { parentId: '1', backendDOMNodeId: 2, value: { value: 12345 }, properties: [{ name: 'editable', value: { value: 'plaintext' } }] }),
          node('3', 'Date', 'Expiry', { parentId: '1', backendDOMNodeId: 3, childIds: ['4', '5'], value: { value: '2031-07' } }),
          node('4', 'spinbutton', 'Month', { parentId: '3', backendDOMNodeId: 4, value: { value: 7 } }),
          node('5', 'spinbutton', 'Year', { parentId: '3', backendDOMNodeId: 5, value: { value: 2031 } }),
          node('6', 'spinbutton', 'Guests', { parentId: '1', backendDOMNodeId: 6, value: { value: 42 } }),
        ],
      })
      .on('DOM.describeNode', (params: Record<string, unknown>) => ({ node: { nodeName: 'INPUT', attributes: (params['backendNodeId'] as number) <= 3 ? ['name', name] : [] } }));
    return new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
  };

  it('show no value in read_page and match on none in find', async () => {
    const page = pageWithNumbers('card_code');
    await page.attach();
    const shown = await page.readPage({});
    expect(shown, 'the number field and the date field without a value, and nothing below the date').toMatch(/spinbutton "Code" \[ref_\d+\]\n +Date "Expiry" \[ref_\d+\]\n +spinbutton "Guests" value="42"/);
    expect(await page.readPage({ filter: 'interactive' }), 'a listing that has the parts of a date and not the date').toMatch(/^spinbutton "Code" \[ref_\d+\]\nspinbutton "Guests" value="42" \[ref_\d+\]$/);
    for (const query of ['12345', '2031', 'Month']) expect(await page.find(query), `a search for ${query}`).toContain('No elements match');
  });

  it('show nothing for the ref that a part of a date had before the date was filled in', async () => {
    let day = '';
    const cdp = new FakeCdp()
      .on('Runtime.evaluate', noFields)
      .on('Accessibility.getFullAXTree', () => ({
        nodes: [
          node('1', 'RootWebArea', 'Sample', { childIds: ['2'], backendDOMNodeId: 1 }),
          node('2', 'Date', 'Expiry', { parentId: '1', backendDOMNodeId: 2, childIds: ['3'], value: { value: day } }),
          node('3', 'spinbutton', 'Month', { parentId: '2', backendDOMNodeId: 3, value: { value: day.slice(5) } }),
        ],
      }))
      .on('DOM.describeNode', (params: Record<string, unknown>) => ({ node: { nodeName: 'INPUT', attributes: params['backendNodeId'] === 2 ? ['autocomplete', 'cc-exp'] : [] } }));
    const page = new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
    await page.attach();
    const ref = /"Month" \[(ref_\d+)\]/.exec(await page.readPage({}))?.[1] ?? '';
    expect(ref, 'the ref of the empty month').not.toBe('');
    day = '2031-07';
    expect(await page.readPage({ refId: ref }), 'the month read by its own ref').toBe('');
  });

  it('show their value under a harmless name', async () => {
    const page = pageWithNumbers('amount');
    await page.attach();
    expect(await page.readPage({}), 'every value').toMatch(/value="12345"[^]*value="2031-07"[^]*value="7"[^]*value="2031"[^]*value="42"/);
  });
});

describe('fields that the accessibility tree marks protected', () => {
  it('shows no value in read_page and does not match on it in find, whatever the attributes say', async () => {
    const value = derive('protected', 15);
    const cdp = new FakeCdp()
      .on('Runtime.evaluate', noFields)
      .on('Accessibility.getFullAXTree', {
        nodes: [
          node('1', 'RootWebArea', 'Sample', { childIds: ['2'], backendDOMNodeId: 1 }),
          node('2', 'textbox', 'Pin', { parentId: '1', backendDOMNodeId: 2, value: { value }, properties: [{ name: 'protected', value: { value: true } }] }),
        ],
      })
      .on('DOM.describeNode', { node: { nodeName: 'INPUT', attributes: ['type', 'text', 'name', 'pin'] } });
    const page = new PageSession({ transport: cdp, patternWorker: PATTERN_WORKER });
    await page.attach();
    expect(await page.readPage({}), 'read_page').not.toContain(value);
    expect(await page.find(value.slice(0, 5)), 'find on a piece of the value').toContain('No elements match');
  });
});

