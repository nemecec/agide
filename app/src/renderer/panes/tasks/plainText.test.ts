import { describe, expect, it } from 'vitest';

const raw = import.meta.glob<string>(['./*.ts', './*.tsx', '!./*.test.ts'], { query: '?raw', import: 'default', eager: true });
const sources = Object.entries(raw).map(([path, text]) => ({ name: path.replace('./', ''), text }));

describe('untrusted text in the tasks pane', () => {
  it('has sources to scan', () => {
    expect(sources.map((source) => source.name), 'the pane files are found').toEqual(expect.arrayContaining(['TasksPane.tsx', 'TaskRow.tsx', 'TaskDialog.tsx', 'ReminderDialog.tsx', 'ReminderList.tsx']));
  });

  it('never writes markup, links or scripts from task or reminder text', () => {
    const offenders = sources.filter((source) => /dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write|outerHTML|href=|window\.open|<a[\s>]|Markdown/.test(source.text)).map((source) => source.name);
    expect(offenders, 'files that write markup or make links').toEqual([]);
  });
});
