// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { MarkdownView } from './MarkdownView';
import { PREVIEW_MAX_CHARS } from './markdownTree';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

async function show(text: string, responders: Record<string, unknown> = {}): Promise<HTMLElement> {
  fake = installFakeApi(responders);
  rendered = await render(createElement(MarkdownView, { text, folderId: 'folder-1' }));
  return rendered.container.querySelector<HTMLElement>('[data-testid="note-preview"]') ?? rendered.container;
}
const calls = (id: string): unknown[] => fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input);

describe('MarkdownView: what it draws', () => {
  it('draws headings with their source line, paragraphs, emphasis, lists and quotes', async () => {
    const view = await show('# Title\n\nsome *soft* and **loud** and ~~old~~ words\n\n- one\n- two\n\n1. first\n\n> quoted\n\n---');
    expect(view.querySelector('h1')?.textContent, 'the heading').toBe('Title');
    expect(view.querySelector('h1')?.getAttribute('data-line'), 'the heading names its source line').toBe('1');
    expect(view.querySelector('em')?.textContent, 'emphasis').toBe('soft');
    expect(view.querySelector('strong')?.textContent, 'strong').toBe('loud');
    expect(view.querySelector('del')?.textContent, 'strike-through').toBe('old');
    expect([...view.querySelectorAll('ul li')].map((item) => item.textContent), 'the bullet list').toEqual(['one', 'two']);
    expect(view.querySelector('ol li')?.textContent, 'the numbered list').toBe('first');
    expect(view.querySelector('blockquote')?.textContent, 'the quote').toBe('quoted');
    expect(view.querySelector('hr'), 'the rule').not.toBeNull();
  });

  it('draws task items as read-only checkboxes', async () => {
    const view = await show('- [x] done\n- [ ] open');
    const boxes = [...view.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((box) => box.checked), 'checked and open').toEqual([true, false]);
    expect(boxes.every((box) => box.disabled), 'none can be changed here').toBe(true);
  });

  it('draws a table and code blocks as text', async () => {
    const view = await show('| a | b |\n|---|:-:|\n| 1 | 2 |\n\n```\nlet x = "<b>";\n```');
    expect(view.querySelector('th')?.textContent, 'the header cell').toBe('a');
    expect(view.querySelectorAll('td').length, 'the body cells').toBe(2);
    expect(view.querySelector('pre code')?.textContent, 'the code as text').toBe('let x = "<b>";');
    expect(view.querySelector('pre code b'), 'no element made from the code').toBeNull();
  });
});

describe('MarkdownView: text from agents never becomes markup or acts by itself', () => {
  it('shows raw HTML, block and inline, as text', async () => {
    const view = await show('<script>window.__ran = true</script>\n\nA <img src=x onerror="window.__ran = true"> and <b>bold</b> line');
    expect(view.querySelector('script'), 'no script element').toBeNull();
    expect(view.querySelector('img'), 'no image element').toBeNull();
    expect(view.querySelector('b'), 'no element from inline HTML').toBeNull();
    expect(view.textContent, 'the HTML as text').toContain('<script>window.__ran = true</script>');
    expect(view.textContent, 'inline HTML as text').toContain('<b>bold</b>');
    expect((window as unknown as { __ran?: boolean }).__ran, 'nothing ran').toBeUndefined();
  });

  it('shows an image as its alt text and address and fetches nothing', async () => {
    const view = await show('![the alt](https://example.test/track.png)');
    expect(view.querySelector('img'), 'no image element').toBeNull();
    expect(view.querySelector('[data-testid="note-image"]')?.textContent, 'the alt text and the address').toBe('[image: the alt] https://example.test/track.png');
  });

  it('shows a link with a scheme that does not act as text with its destination, without a link element', async () => {
    const view = await show('[click](javascript:window.__ran=true) [file](file:///etc/passwd) [cmd](command:workbench.action.reload)');
    expect(view.querySelectorAll('a').length, 'no anchors').toBe(0);
    expect(view.querySelectorAll('[data-testid="note-dead-link"]').length, 'three dead links').toBe(3);
    expect(view.textContent, 'the destination is visible').toContain('(javascript:window.__ran=true)');
    expect(view.textContent, 'the file destination is visible').toContain('(file:///etc/passwd)');
    expect(calls('browser_new_tab'), 'no surface was opened').toEqual([]);
  });

  it('draws a web link as a link without an address of its own, and opens it only on a click, in a browser surface of the folder', async () => {
    const view = await show('[site](https://example.test/page)', { browser_new_tab: { leafId: 'l', node: { id: 'tab-node' } }, ui_focus_node: {} });
    const link = view.querySelector<HTMLElement>('[data-testid="note-link"]')!;
    expect(link.hasAttribute('href'), 'no href that the page could navigate to').toBe(false);
    expect(link.getAttribute('title'), 'the address shows on hover').toBe('https://example.test/page');
    await flush();
    expect(calls('browser_new_tab'), 'rendering opens nothing').toEqual([]);
    await click(link);
    expect(calls('browser_new_tab'), 'the click opens a tab in the folder of the note').toEqual([{ folderId: 'folder-1', url: 'https://example.test/page' }]);
    expect(calls('ui_focus_node'), 'and shows it').toEqual([{ nodeId: 'tab-node' }]);
  });

  it('opens an agide node link in the app and a note link through the note\'s node', async () => {
    const view = await show('[node](agide:node/abc) [note](agide:note/n9)', { ui_focus_node: {}, note_get: { id: 'n9', nodeId: 'leaf-9' } });
    const [node, note] = [...view.querySelectorAll<HTMLElement>('[data-testid="note-link"]')];
    await click(node!);
    expect(calls('ui_focus_node'), 'the node').toEqual([{ nodeId: 'abc' }]);
    await click(note!);
    expect(calls('note_get'), 'the note is looked up').toEqual([{ noteId: 'n9' }]);
    expect(calls('ui_focus_node').at(-1), 'its leaf is shown').toEqual({ nodeId: 'leaf-9' });
  });

  it('opens a task through its linked node or folder, and an item in the inbox', async () => {
    const view = await show('[task](agide:task/t1) [item](agide:item/i1)', {
      task_list: { tasks: [{ id: 't1', folderId: 'f-task', linkNodeId: 'node-task' }] },
      ui_focus_node: {},
      inbox_open_item: {},
    });
    const [task, item] = [...view.querySelectorAll<HTMLElement>('[data-testid="note-link"]')];
    await click(task!);
    expect(calls('ui_focus_node'), 'the node the task links to').toEqual([{ nodeId: 'node-task' }]);
    await click(item!);
    expect(calls('inbox_open_item'), 'the inbox item').toEqual([{ itemId: 'i1' }]);
  });

  it('says why a link did not open', async () => {
    const view = await show('[task](agide:task/gone)', { task_list: { tasks: [] } });
    await click(view.querySelector<HTMLElement>('[data-testid="note-link"]')!);
    await flush();
    expect(view.querySelector('[data-testid="note-link-failure"]')?.textContent, 'the failure is shown').toContain('The task is gone');
  });

  it('shows control and bidirectional characters as escapes', async () => {
    const view = await show('text ‮reversed\u0007 and​hidden');
    expect(view.textContent, 'the characters are visible escapes').toContain('\\u{202E}');
    expect(view.textContent, 'the bell').toContain('\\u{0007}');
    expect(view.textContent, 'the zero-width space').toContain('\\u{200B}');
  });

  it('shows a text above the bound as escaped plain text with a hint, and does not render it', async () => {
    await show(`# not a heading\u202E\n${'x'.repeat(PREVIEW_MAX_CHARS)}`);
    const view = rendered!.container;
    expect(view.querySelector('[data-testid="note-preview-large"]'), 'the hint').not.toBeNull();
    expect(view.querySelector('h1'), 'the Markdown of the long text is not rendered').toBeNull();
    const plain = view.querySelector('pre')?.textContent ?? '';
    expect(plain.startsWith('# not a heading\\u{202E}'), 'the text shows as it is, with the control character escaped').toBe(true);
  });

  it('renders a text at the bound', async () => {
    await show(`# Title\n${'x'.repeat(PREVIEW_MAX_CHARS - 8)}`);
    expect(rendered!.container.querySelector('h1')?.textContent, 'a text of the bound still renders').toBe('Title');
  });
});

it('shows a deeply nested document as complete plain text with a notice', async () => {
  const text = '> '.repeat(2500) + 'kept text';
  await show(text);
  expect(rendered!.container.querySelector('[data-testid="note-preview-plain"] pre')?.textContent).toBe(text);
  expect(rendered!.container.querySelector('[data-testid="note-preview-large"]')?.textContent).toContain('plain text');
});
