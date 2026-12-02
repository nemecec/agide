// Builds the editor probe page with the electron-vite of app/node_modules, from a copy of app/src in the scratch folder,
// so the probe runs the real components of renderer/editor. Usage: node build.mjs <scratch> [app folder]
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = resolve(process.argv[2]);
const app = resolve(process.argv[3] ?? join(here, '..', '..', '..', 'app'));
const electronVite = await import(pathToFileURL(join(app, 'node_modules', 'electron-vite', 'dist', 'index.js')).href);

rmSync(join(scratch, 'src'), { recursive: true, force: true });
cpSync(join(app, 'src'), join(scratch, 'src'), { recursive: true });
rmSync(join(scratch, 'probe'), { recursive: true, force: true });
mkdirSync(join(scratch, 'probe'), { recursive: true });
cpSync(join(here, 'src'), join(scratch, 'probe'), { recursive: true });
if (!existsSync(join(scratch, 'node_modules'))) symlinkSync(join(app, 'node_modules'), join(scratch, 'node_modules'));
writeFileSync(join(scratch, 'package.json'), JSON.stringify({ name: 'w-monaco-probe', private: true, type: 'module' }));

// The Content-Security-Policy of the app's page, so the probe runs under the policy that ships.
const page = readFileSync(join(app, 'src', 'renderer', 'index.html'), 'utf8');
const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/u.exec(page)?.[1];
if (csp === undefined) throw new Error('no Content-Security-Policy in the app page');
writeFileSync(join(scratch, 'probe', 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="UTF-8" /><meta http-equiv="Content-Security-Policy" content="${csp}" /><title>w-monaco probe</title></head>
<body style="margin:0"><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>
`);
const outDir = join(scratch, 'out');
rmSync(outDir, { recursive: true, force: true });
const configFile = join(scratch, 'electron.vite.probe.config.mjs');
writeFileSync(configFile, `import react from '@vitejs/plugin-react';
export default { renderer: { plugins: [react()], root: ${JSON.stringify(join(scratch, 'probe'))}, worker: { format: 'es' },
  build: { outDir: ${JSON.stringify(outDir)}, emptyOutDir: true, minify: true, reportCompressedSize: false, chunkSizeWarningLimit: 100000,
    rollupOptions: { input: ${JSON.stringify(join(scratch, 'probe', 'index.html'))} } } } };
`);
await electronVite.build({ configFile, root: scratch, logLevel: 'warn' });
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const files = walk(outDir);
console.log(`built ${files.length} files, ${Math.round(files.reduce((n, f) => n + readFileSync(f).length, 0) / 1024)} KB under ${relative(scratch, outDir)}`);
