// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ItemCard } from './ItemCard';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

it('shows characters that hide or reorder text as escapes in the raw input, the summary of the project and the link', async () => {
  const mark = '\u202E';
  const row = {
    id: 'i1',
    folderId: 'f1',
    folderRemoved: false,
    kind: 'approval',
    state: 'new',
    urgency: 'normal',
    source: 'hook',
    origin: 'hook:PermissionRequest',
    message: 'Wants to run Bash',
    textAuthor: 'agent',
    payload: { toolName: 'Bash', toolInput: { command: `rm ${mark}x` } },
    linkAnchor: { url: `https://host/${mark}a` },
    occurrences: 1,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
  } as ItemRow;
  installFakeApi({ inbox_context: { project: { id: 'f1', name: 'Project', summary: `First\nsec${mark}ond` } }, inbox_mark_seen: {} });
  rendered = await render(createElement(ItemCard, { item: row, canPeek: false, peeking: false, onPeek: () => undefined }));
  const textOf = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent;
  expect(textOf('inbox-raw'), 'raw input').toBe('{\n  "command": "rm \\u{202E}x"\n}');
  expect(textOf('inbox-project-summary'), 'summary').toBe('First\nsec\\u{202E}ond');
  expect(textOf('inbox-url'), 'link').toBe('https://host/\\u{202E}a');
});
