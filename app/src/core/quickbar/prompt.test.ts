import { describe, expect, it } from 'vitest';
import { QUICKBAR_ALLOW_LIST } from './allowList';
import { catalogueOf } from './catalogue';
import { quickbarPrompt } from './prompt';
import { QuickbarWorld } from './quickbarTestKit';

function world(): QuickbarWorld {
  const w = new QuickbarWorld();
  w.node({ id: 'f-secret-id', kind: 'folder', title: 'Customer Acme folder', parentId: null });
  w.current = 'f-secret-id';
  w.tabs.set('f-secret-id', 'https://intranet.example/secret');
  return w;
}

describe('quickbarPrompt', () => {
  it('puts the request inside its own block, after the catalogue, between lines with the marker', () => {
    const prompt = quickbarPrompt(catalogueOf(world().facts), 'open the pair layout', 'abc123');
    const lines = prompt.split('\n');
    const begin = lines.indexOf('BEGIN REQUEST abc123');
    expect(begin, 'the request block begins').toBeGreaterThan(lines.indexOf('END CATALOGUE abc123'));
    expect(lines.slice(begin, begin + 3), 'the text between the request markers').toEqual(['BEGIN REQUEST abc123', 'open the pair layout', 'END REQUEST abc123']);
    expect(lines.filter((line) => line === 'open the pair layout'), 'the text appears once').toHaveLength(1);
    expect(prompt.endsWith('Answer with the JSON object only.\n'), 'the instruction comes again at the end').toBe(true);
  });

  it('makes a new random marker each time', () => {
    const marker = (prompt: string): string | undefined => /BEGIN REQUEST ([0-9a-f]+)/.exec(prompt)?.[1];
    const first = marker(quickbarPrompt([], 'x'));
    expect(first, 'a marker of 24 hex digits').toMatch(/^[0-9a-f]{24}$/);
    expect(marker(quickbarPrompt([], 'x')), 'another marker').not.toBe(first);
  });
});

describe('catalogueOf', () => {
  it('holds the allow-list only, with registry titles, descriptions and the JSON Schema of each bar input', () => {
    const catalogue = catalogueOf(world().facts);
    expect(catalogue.map((item) => item.id), 'the ids of the allow-list').toEqual(QUICKBAR_ALLOW_LIST.map((entry) => entry.id));
    expect(catalogue.find((item) => item.id === 'layout_switch'), 'the layouts as an enum').toMatchObject({ title: 'Switch layout', input: { properties: { layoutId: { enum: ['default', 'pair'] } }, required: ['layoutId'] } });
    expect(catalogue.find((item) => item.id === 'task_start')?.input, 'task_start takes a source only').toMatchObject({ properties: { source: { type: 'string' } }, additionalProperties: false });
    expect(Object.keys(catalogue.find((item) => item.id === 'task_start')?.input.properties ?? {}), 'no instruction field').toEqual(['source']);
  });

  it('holds no node id, node title or URL of the window', () => {
    const text = JSON.stringify(catalogueOf(world().facts));
    expect(text, 'no node title').not.toContain('Customer Acme');
    expect(text, 'no node id').not.toContain('f-secret-id');
    expect(text, 'no URL').not.toContain('intranet.example');
  });
});

it('includes layout titles alongside ids in the model catalogue', () => {
  const w = world();
  w.layouts = [{ id: 'opaque-id', title: 'Morning review' }];
  expect(quickbarPrompt(catalogueOf(w.facts), 'Morning review'), 'model can map title to layout id').toContain('opaque-id: Morning review');
});
