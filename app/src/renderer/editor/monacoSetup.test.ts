import { describe, expect, it, vi } from 'vitest';
import type { Monaco } from './monacoLoader';

const calls = vi.hoisted(() => [] as string[]);
vi.mock('./themeBridge', () => ({ installMonacoTheme: () => void calls.push('theme') }));
vi.mock('./keymap', () => ({ applyDisabledKeys: () => void calls.push('keys') }));

const { refuseLinks, setupMonaco } = await import('./monacoSetup');

interface Opener {
  open(resource: unknown): boolean | Promise<boolean>;
}

function fakeMonaco() {
  const openers: Opener[] = [];
  const monaco = { editor: { registerLinkOpener: (opener: Opener) => void openers.push(opener) } };
  return { monaco: monaco as unknown as Monaco, openers };
}

describe('refuseLinks', () => {
  it('registers one opener that reports every scheme as handled, so no link opens anywhere', async () => {
    const { monaco, openers } = fakeMonaco();
    refuseLinks(monaco);
    expect(openers, 'one opener').toHaveLength(1);
    for (const target of ['https://example.org/a', 'http://example.org', 'javascript:alert(1)', 'command:workbench.action.reload', 'file:///etc/hosts', 'agide-file:/worktree/s1/a.ts']) {
      expect(await openers[0]!.open({ toString: () => target }), `${target} is handled and opened by nobody`).toBe(true);
    }
  });
});

describe('setupMonaco', () => {
  it('sets the theme, the disabled keys and the link opener', () => {
    calls.length = 0;
    const { monaco, openers } = fakeMonaco();
    setupMonaco(monaco);
    expect(calls, 'theme and keys').toEqual(['theme', 'keys']);
    expect(openers, 'the link opener').toHaveLength(1);
  });
});
