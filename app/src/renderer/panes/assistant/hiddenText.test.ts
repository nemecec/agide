import { expect, it } from 'vitest';
import { HIDDEN, summaryTextOf } from '../../../core/summary/summaryText';
import { assistantTitle } from '../../../core/assistant/projection';
import { QUICKBAR_ALLOW_LIST } from '../../../core/quickbar/allowList';
import { QuickbarWorld } from '../../../core/quickbar/quickbarTestKit';
import { plainText } from '../review/plainText';

it.each([0x2065, 0xe0000, 0xe0002, 0xe0080, 0xe0fff, 0x115f, 0x1160, 0x3164, 0xffa0, 0xfe0f])('uses one hidden class for code point %s', point => {
  const hidden = String.fromCodePoint(point);
  const title = `a${hidden}b`;
  const escaped = `a\\u{${point.toString(16).toUpperCase().padStart(4, '0')}}b`;
  expect(HIDDEN.test(hidden), 'shared class includes code point').toBe(true);
  expect(summaryTextOf(title, 4096), 'tree names and summaries escape hidden text').toBe(escaped);
  expect(plainText(title), 'plain text escapes hidden text').toBe(escaped);
  expect(assistantTitle(title), 'assistant cannot read hidden text').toBe('ab');
  const entry = QUICKBAR_ALLOW_LIST.find(e => e.id === 'ui_create_folder')!;
  expect(entry.barInput(new QuickbarWorld().facts).safeParse({ ...entry.sample, title }).success, 'quick bar refuses hidden titles').toBe(false);
});
