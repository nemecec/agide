import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIBRARY, loadLibrary } from './library';

function options(inElectron: boolean, log: string[], env: Record<string, string | undefined> = {}) {
  return {
    inElectron,
    env,
    importLibrary: async () => {
      log.push('import the library');
      return { ElectronChromeExtensions: class Fake {}, setSessionPartitionResolver: () => undefined };
    },
    importDebug: async () => ({
      default: {
        // As `debug` does: `disable()` saves the empty list, which deletes `DEBUG` from the environment.
        disable: () => {
          log.push('disable debug');
          const previous = env['DEBUG'] ?? '';
          delete env['DEBUG'];
          return previous;
        },
      },
    }),
    preloadPath: () => {
      log.push('resolve preload');
      return '/lib/electron-chrome-extensions/preload.js';
    },
  };
}

describe('loadLibrary', () => {
  it('loads nothing outside Electron and leaves the environment, so unit runs never touch the library', async () => {
    const log: string[] = [];
    const env = { DEBUG: '*' };
    expect(await loadLibrary(options(false, log, env)), 'no library').toBeUndefined();
    expect(log, 'no import').toEqual([]);
    expect(env, 'DEBUG stays').toEqual({ DEBUG: '*' });
  });

  it("switches the library's debug output off right after its import and keeps DEBUG for the processes started later", async () => {
    const log: string[] = [];
    const env: Record<string, string | undefined> = { DEBUG: 'electron-chrome-extensions:*', OTHER: 'x' };
    const loaded = await loadLibrary(options(true, log, env));
    expect(typeof loaded?.ElectronChromeExtensions, 'the class').toBe('function');
    expect(typeof loaded?.setSessionPartitionResolver, 'the partition resolver setter').toBe('function');
    expect(loaded?.preloadPath, 'the preload file of the library').toBe('/lib/electron-chrome-extensions/preload.js');
    expect(log, 'debug is disabled after the import and before anything else').toEqual(['import the library', 'disable debug', 'resolve preload']);
    expect(env, 'DEBUG is there again and the other variables stay').toEqual({ DEBUG: 'electron-chrome-extensions:*', OTHER: 'x' });
  });

  it('adds no DEBUG when there was none', async () => {
    const env: Record<string, string | undefined> = { OTHER: 'x' };
    await loadLibrary(options(true, [], env));
    expect('DEBUG' in env, 'no DEBUG variable').toBe(false);
  });

  it('leaves the app without extensions when the import fails, debug cannot be switched off or the preload does not resolve', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const env: Record<string, string | undefined> = { DEBUG: 'x:*' };
      await expect(loadLibrary({ ...options(true, [], env), importLibrary: () => Promise.reject(new Error('Cannot find package /secret/path')) }), 'no library when the import rejects').resolves.toBeUndefined();
      await expect(loadLibrary({ ...options(true, [], env), importDebug: () => Promise.reject(new Error('Cannot find package debug')) }), 'no library when debug cannot be switched off').resolves.toBeUndefined();
      const unresolved = loadLibrary({
        ...options(true, [], env),
        preloadPath: () => {
          throw new Error('ERR_PACKAGE_PATH_NOT_EXPORTED');
        },
      });
      await expect(unresolved, 'no library when the preload does not resolve').resolves.toBeUndefined();
      expect(error, 'one line each').toHaveBeenCalledTimes(3);
      expect(String(error.mock.calls[0]?.[0]), 'the line names no path of the failure').not.toContain('/secret/path');
    } finally {
      error.mockRestore();
    }
  });

  it('is not loaded in the unit run', () => {
    expect(LIBRARY, 'the module value without Electron').toBeUndefined();
  });
});

describe('the debug package of the library', () => {
  const appDir = join(import.meta.dirname, '..', '..', '..', '..');
  const fromApp = createRequire(join(appDir, 'package.json'));
  // The package exports no `package.json`; its folder is the real path of the app's link to it.
  const fromLibrary = createRequire(join(realpathSync(join(appDir, 'node_modules', 'electron-chrome-extensions')), 'package.json'));

  it("is the same file from the app and from the library, so disable() reaches the library's instance", () => {
    const appDebug = realpathSync(fromApp.resolve('debug'));
    expect(appDebug, 'the app resolves debug').toMatch(/debug/);
    expect(appDebug, 'the real path of the library resolves to the same file').toBe(realpathSync(fromLibrary.resolve('debug')));
  });

  it('switches off every namespace of the main process at disable(), for instances created before it and after it', async () => {
    const createDebug = (await import('debug')).default;
    const variable = process.env['DEBUG'];
    const namespaces = createDebug.disable();
    try {
      createDebug.enable('another-dependency:*');
      const before = createDebug('another-dependency:before');
      expect(before.enabled, 'on before disable()').toBe(true);
      createDebug.disable();
      expect(before.enabled, 'an instance created before disable() is off').toBe(false);
      expect(createDebug('another-dependency:after').enabled, 'an instance created after disable() is off').toBe(false);
    } finally {
      createDebug.enable(namespaces);
      if (variable === undefined) delete process.env['DEBUG'];
      else process.env['DEBUG'] = variable;
    }
  });

  it('is the version the app pins', () => {
    const pinned = (JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies['debug'];
    const installed = (JSON.parse(readFileSync(fromLibrary.resolve('debug/package.json'), 'utf8')) as { version: string }).version;
    expect(installed, "the library's debug is the pinned version").toBe(pinned);
  });
});
