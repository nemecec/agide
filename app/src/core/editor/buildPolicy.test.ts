import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../../renderer/index.html', import.meta.url), 'utf8');
const config = readFileSync(new URL('../../../electron.vite.config.ts', import.meta.url), 'utf8');
const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/u.exec(html)?.[1] ?? '';

describe('the renderer page and build for the editor (0047 section 5.2)', () => {
  it('allows workers from the app only and keeps scripts to the app with no eval, no WebAssembly compile and no blob source', () => {
    const directives = Object.fromEntries(policy.split(';').map((part) => part.trim().split(/\s+/u)).map(([name, ...values]) => [name, values]));
    expect(directives['worker-src'], 'workers come from the app').toEqual(["'self'"]);
    expect(directives['script-src'], 'scripts come from the app').toEqual(["'self'"]);
    expect(policy, 'no eval, no wasm-unsafe-eval, no blob: source and no remote source').not.toMatch(/unsafe-eval|wasm-unsafe-eval|blob:|https?:/u);
  });

  it('builds the renderer minified with workers as ES module files', () => {
    expect(config, 'workers are modules').toMatch(/worker:\s*\{\s*format:\s*'es'\s*\}/u);
    expect(config, 'the renderer is minified').toMatch(/build:\s*\{\s*minify:\s*true\s*\}/u);
  });
});
