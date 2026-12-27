// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThemeDocument } from '../../../core/theme/index';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { ImportThemeDialog } from './ImportThemeDialog';

const theme: ThemeDocument = {
  schema: 1,
  id: 'plain-dark',
  name: 'Plain Dark',
  kind: 'dark',
  extends: 'agide-dark',
  tokens: {},
  license: { spdx: 'MIT', copyright: 'Copyright (c) 2024 Acme', text: 'MIT License text' },
  source: { kind: 'vscode-file', name: 'Plain Dark', extension: 'acme.plain', version: '1.0.0', sha256: 'abcdef0123456789abcdef' },
};
const result = { saved: false, theme, adjustments: [{ token: 'text.secondary', from: '#777777', to: '#999999', reason: '3.00 to 1 on selection; target 4.5' }], warnings: [] };

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const field = () => document.querySelector<HTMLInputElement>('[data-testid="theme-import-file"]');
async function choose(name: string, content = '{}'): Promise<void> {
  const input = field();
  if (!input) throw new Error('file input not found');
  const file = new File([content], name);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(content).buffer });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
  await flush();
}
const imports = (fake: FakeApi) => fake.invoke.mock.calls.filter((call) => call[0] === 'theme_import');
const button = (name: string) => [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === name);
const open = async (fake: FakeApi, onKept = vi.fn()) => {
  rendered = await render(createElement(ImportThemeDialog, { onClose: () => undefined, onKept }));
  return { fake, onKept };
};

describe('ImportThemeDialog', () => {
  it('shows the license, the source and the adjustments before Keep, and saves on Keep', async () => {
    const fake = installFakeApi({ theme_import: (input: unknown) => ({ ...result, saved: (input as { dryRun: boolean }).dryRun === false }) });
    const { onKept } = await open(fake);
    expect(button('Keep theme')?.disabled, 'Keep waits for a file').toBe(true);
    await choose('plain.json', '{"colors":{}}');
    expect(imports(fake)[0], 'the first call is a dry run with the file content').toEqual(['theme_import', { data: btoa('{"colors":{}}'), fileName: 'plain.json', dryRun: true }]);
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="theme-import-license"]')?.value, 'full license text').toBe('MIT License text');
    expect(document.querySelector('[data-testid="theme-import-source"]')?.textContent, 'extension, version and hash').toContain('acme.plain · 1.0.0');
    expect(document.querySelector('[data-testid="theme-import-adjustments"]')?.textContent, 'adjustment rows').toContain('#999999');
    await act(async () => button('Keep theme')?.click());
    await flush();
    expect(imports(fake).at(-1), 'Keep imports without dryRun').toEqual(['theme_import', { data: btoa('{"colors":{}}'), fileName: 'plain.json', dryRun: false }]);
    expect(onKept, 'the picker refreshes').toHaveBeenCalled();
  });

  it('says below the choice what the import reads of a package with several themes', async () => {
    const message = 'The package holds several themes. It lists 41 themes, and the import reads the first 40.';
    const fake = installFakeApi({ theme_import: { ok: false, error: { code: 'invalid_input', message, details: { labels: ['A', 'B'], issues: [{ code: 'invalid_value', message }] } } } });
    await open(fake);
    await choose('many.vsix');
    expect(document.body.textContent, 'the limit is named').toContain(message);
  });

  it('asks for a license when the file has none and offers the unknown license', async () => {
    const fake = installFakeApi({
      theme_import: (input: unknown) => ((input as { license?: unknown }).license ? result : { ok: false, error: { code: 'invalid_input', message: 'license', details: { issues: [{ code: 'license_missing' }] } } }),
    });
    await open(fake);
    await choose('plain.json');
    expect(document.querySelector('[data-testid="theme-import-license-form"]'), 'license form shown').not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="theme-import-license-unknown"]')?.click());
    await flush();
    const last = imports(fake).at(-1)?.[1] as { license: { spdx: string } };
    expect(last.license.spdx, 'the unknown license is sent').toBe('LicenseRef-unknown');
    expect(document.querySelector('[data-testid="theme-import-review"]'), 'review shown after the license').not.toBeNull();
  });

  it('keeps the original colours when the user asks', async () => {
    const fake = installFakeApi({ theme_import: result });
    await open(fake);
    await choose('plain.json');
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="theme-import-keep-original"]')?.click());
    await flush();
    expect(imports(fake).at(-1)?.[1], 'the analysis repeats with keepOriginalContrast').toMatchObject({ keepOriginalContrast: true, dryRun: true });
  });

  it('shows the message when the file cannot be imported', async () => {
    const fake = installFakeApi({ theme_import: { ok: false, error: { code: 'invalid_input', message: 'The file is not valid JSON. Unexpected token', details: { issues: [{ code: 'invalid_json' }] } } } });
    await open(fake);
    await choose('broken.json');
    expect(document.body.textContent, 'the failure is shown').toContain('The file is not valid JSON.');
    expect(button('Keep theme')?.disabled, 'Keep stays disabled').toBe(true);
  });

  describe('with answers in another order than the choices', () => {
    /** Every import waits until the test answers it. */
    const held = () => {
      const answers: ((value: unknown) => void)[] = [];
      const fake = installFakeApi({ theme_import: () => new Promise((resolve) => answers.push(resolve)) });
      return { fake, answer: (index: number, value: unknown) => act(async () => answers[index]!(value)) };
    };
    const named = (name: string) => ({ ...result, theme: { ...theme, name } });
    const review = () => document.querySelector('[data-testid="theme-import-review"]')?.textContent ?? '';

    it('shows the review of the file that the user picked last, and Keep waits for it', async () => {
      const { fake, answer } = held();
      await open(fake);
      await choose('first.json', 'first');
      await choose('second.json', 'second');
      await answer(0, named('First theme'));
      expect(button('Keep theme')?.disabled, 'Keep waits for the second file').toBe(true);
      await answer(1, named('Second theme'));
      expect(review(), 'the second file').toContain('Second theme');
      expect(button('Keep theme')?.disabled, 'Keep takes what the review shows').toBe(false);
    });

    it('does not go back to the first file when its review comes last', async () => {
      const { fake, answer } = held();
      await open(fake);
      await choose('first.json', 'first');
      await choose('second.json', 'second');
      await answer(1, named('Second theme'));
      await answer(0, named('First theme'));
      expect(review(), 'the second file').toContain('Second theme');
    });

    it('shows the review of a choice from after Keep when the save is refused', async () => {
      const { fake, answer } = held();
      await open(fake);
      await choose('first.json', 'first');
      await answer(0, named('First theme'));
      await act(async () => button('Keep theme')!.click());
      await choose('second.json', 'second');
      await answer(1, { ok: false, error: { code: 'failed', message: 'The theme could not be saved.' } });
      expect(document.body.textContent, 'no refusal beside the second file').not.toContain('The theme could not be saved.');
      await answer(2, named('Second theme'));
      expect(review(), 'the second file').toContain('Second theme');
    });

    it('says that a picked file cannot be read, and takes the next one', async () => {
      const { fake, answer } = held();
      await open(fake);
      await choose('first.json', 'first');
      const input = field()!;
      const broken = new File([''], 'broken.json');
      Object.defineProperty(broken, 'arrayBuffer', { value: () => Promise.reject(new Error('The file could not be read.')) });
      Object.defineProperty(input, 'files', { value: [broken], configurable: true });
      await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
      await answer(0, named('First theme'));
      expect(document.body.textContent, 'the reason').toContain('The file could not be read.');
      expect(button('Keep theme')?.disabled, 'nothing to keep').toBe(true);
      await choose('second.json', 'second');
      await answer(1, named('Second theme'));
      expect(button('Keep theme')?.disabled, 'the next file can be kept').toBe(false);
    });

    it('leaves the picked file alone when the one before it cannot be read', async () => {
      const { fake, answer } = held();
      await open(fake);
      let refuse!: (reason: Error) => void;
      const input = field()!;
      const broken = new File([''], 'broken.json');
      Object.defineProperty(broken, 'arrayBuffer', { value: () => new Promise((_, reject) => { refuse = reject; }) });
      Object.defineProperty(input, 'files', { value: [broken], configurable: true });
      await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
      await choose('second.json', 'second');
      await act(async () => refuse(new Error('The file could not be read.')));
      expect(document.body.textContent, 'no reason beside the second file').not.toContain('The file could not be read.');
      await answer(0, named('Second theme'));
      expect(review(), 'the second file').toContain('Second theme');
    });

    it('takes the first file for nothing when it is read after the second', async () => {
      const { fake, answer } = held();
      await open(fake);
      let read!: (value: ArrayBuffer) => void;
      const input = field()!;
      const slow = new File(['first'], 'first.json');
      Object.defineProperty(slow, 'arrayBuffer', { value: () => new Promise((resolve) => { read = resolve; }) });
      Object.defineProperty(input, 'files', { value: [slow], configurable: true });
      await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
      await choose('second.json', 'second');
      await act(async () => read(new TextEncoder().encode('first').buffer as ArrayBuffer));
      await answer(0, named('Second theme'));
      expect(imports(fake).map((call) => (call[1] as { fileName: string }).fileName), 'only the second file is analysed').toEqual(['second.json']);
      expect(button('Change file (second.json)'), 'the second file is named').toBeDefined();
    });
  });
});

it('keeps a save exclusive while a choice changes', async () => {
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ theme_import: (input: unknown) => (input as { dryRun: boolean }).dryRun ? result : new Promise(resolve => { finish = resolve; }) });
  const { onKept } = await open(fake);
  await choose('plain.json');
  await act(async () => button('Keep theme')!.click());
  await act(async () => document.querySelector<HTMLElement>('[data-testid="theme-import-keep-original"]')!.click());
  expect(button('Keep theme')!.disabled).toBe(true);
  await act(async () => button('Keep theme')!.click());
  expect(imports(fake).filter(call => (call[1] as { dryRun: boolean }).dryRun === false)).toHaveLength(1);
  await act(async () => finish({ ...result, saved: true }));
  expect(onKept).toHaveBeenCalledTimes(1);
});

it('starts only one save for two presses in the same event', async () => {
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ theme_import: (input: unknown) => (input as { dryRun: boolean }).dryRun ? result : new Promise(resolve => { finish = resolve; }) });
  await open(fake);
  await choose('plain.json');
  await act(async () => { button('Keep theme')!.click(); button('Keep theme')!.click(); });
  expect(imports(fake).filter(call => (call[1] as { dryRun: boolean }).dryRun === false)).toHaveLength(1);
  await act(async () => finish({ ...result, saved: true }));
});
