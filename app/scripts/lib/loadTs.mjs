// Loads TypeScript modules of src/ into a plain Node script through Vite's SSR loader.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// Electron Vite bundles `?modulePath` worker entries in the application build. A script has no such build,
// so the quit worker is built once into a temporary directory, as vitest.config.ts does for the tests.
async function buildQuitWorker() {
  const dir = mkdtempSync(join(tmpdir(), 'agide-script-worker-'));
  try {
    await build({
      root: ROOT,
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: 'src/core/sessionrefs/quitScanWorker.ts',
        outDir: dir,
        rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } },
      },
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, file: join(dir, 'worker.cjs') };
}

export async function loadTs(paths) {
  const worker = await buildQuitWorker();
  let vite;
  let modules;
  try {
    vite = await createServer({
      root: ROOT,
      configFile: false,
      logLevel: 'error',
      appType: 'custom',
      server: { middlewareMode: true, hmr: false, watch: null },
      ssr: { external: true },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [{
        name: 'node-worker-module-path',
        load(id) {
          if (id.endsWith('/quitScanWorker.ts?modulePath')) return `export default ${JSON.stringify(worker.file)}`;
        },
      }],
    });
    modules = await Promise.all(paths.map((path) => vite.ssrLoadModule(path)));
  } catch (error) {
    try {
      await vite?.close();
    } finally {
      rmSync(worker.dir, { recursive: true, force: true });
    }
    throw error;
  }
  return {
    modules,
    close: async () => {
      await vite.close();
      rmSync(worker.dir, { recursive: true, force: true });
    },
  };
}
