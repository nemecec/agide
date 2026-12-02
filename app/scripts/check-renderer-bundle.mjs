// Scans the output of the renderer build for what the content security policy of the app forbids and for what the record of the
// editor (0047 section 8) rules out: code that is built at run time, modules and workers from other origins or from `blob:` and
// `data:`, WebAssembly, the language-service workers of Monaco, and a page whose policy allows any of those. The scan reads
// files; it runs after `pnpm build` and needs no browser.
// Usage: node scripts/check-renderer-bundle.mjs [directory]   (default: out/renderer of this application)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The renderer output may grow to this many bytes of scripts, styles and fonts; the TypeScript worker of Monaco alone is 6.8 MB. */
export const MAX_RENDERER_BYTES = 9 * 1024 * 1024;

/** The workers and mode chunks of the TypeScript, CSS and HTML language services of Monaco; paths use `/`. */
const SERVICE_FILES = /(?:^|\/)(?:ts|css|html)\.worker\b|(?:^|\/)(?:ts|css|html)Mode\b/iu;

/** Code rules for a script. Each `pattern` finds a place; `allow` says which matches are harmless. */
const SCRIPT_RULES = [
  { rule: 'new-function', pattern: /new\s+Function\s*\(/gu, detail: 'builds code from a string with new Function' },
  {
    rule: 'eval-call',
    pattern: /(?<![\w$])(?<!\.\s*)eval\s*\(/gu,
    // A method or a function that is named eval is followed by its body.
    allow: (text, end) => /^[^()]*\)\s*\{/u.test(text.slice(end)),
    detail: 'calls eval',
  },
  { rule: 'eval-indirect', pattern: /\(\s*0\s*,\s*eval\s*\)/gu, detail: 'calls eval through a comma expression' },
  { rule: 'eval-indirect', pattern: /\b(?:globalThis|window|self)\s*\.\s*eval\s*\(/gu, detail: 'calls eval on the global object' },
  {
    rule: 'function-call',
    pattern: /(?<![\w$.])(?<!\bnew\s+)Function\s*\(/gu,
    // A library's feature test calls Function with an empty string to see whether the policy allows it (zod does); it builds nothing.
    allow: (text, end) => /^(?:``|""|'')\s*\)/u.test(text.slice(end)),
    detail: 'builds code from a string with Function',
  },
  { rule: 'string-timer', pattern: /\bset(?:Timeout|Interval)\s*\(\s*["'`]/gu, detail: 'runs a string as code through a timer' },
  { rule: 'remote-module', pattern: /(?:\bimport\s*\(\s*|\bfrom\s*|importScripts\s*\(\s*|new\s+(?:Shared)?Worker\s*\(\s*)["'`](?:https?:)?\/\//gu, detail: 'loads a module or a worker from another origin' },
  { rule: 'blob-or-data-worker', pattern: /new\s+(?:Shared)?Worker\s*\(\s*["'`](?:data|blob):/gu, detail: 'starts a worker from a blob or data URL' },
  { rule: 'webassembly', pattern: /WebAssembly\s*\.\s*(?:instantiate|compile|instantiateStreaming|compileStreaming|Module)\b/gu, detail: 'uses WebAssembly, which the policy does not allow' },
];

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/**
 * Scans files given as `{ path, text }` (text is empty for a binary file). Returns the findings with the rule, the file and a
 * short account. Paths are relative to the scanned directory.
 */
export function scanFiles(files) {
  const findings = [];
  for (const file of files) {
    if (/\.wasm$/iu.test(file.path)) findings.push({ rule: 'wasm-file', file: file.path, detail: 'ships a WebAssembly module' });
    if (SERVICE_FILES.test(file.path)) findings.push({ rule: 'language-service-worker', file: file.path, detail: 'ships a language service of Monaco, which the build leaves out' });
    if (!/\.(?:js|mjs|cjs)$/iu.test(file.path)) continue;
    for (const { rule, pattern, allow, detail } of SCRIPT_RULES) {
      for (const match of file.text.matchAll(pattern)) {
        if (allow?.(file.text, (match.index ?? 0) + match[0].length)) continue;
        findings.push({ rule, file: file.path, detail: `${detail} (line ${String(lineOf(file.text, match.index ?? 0))})` });
      }
    }
  }
  for (const file of files) {
    if (!/\.css$/iu.test(file.path)) continue;
    for (const match of file.text.matchAll(/(?:@import\s*|url\()\s*["']?(?:https?:)?\/\//giu)) findings.push({ rule: 'remote-style', file: file.path, detail: `loads a style or an asset from another origin (line ${String(lineOf(file.text, match.index ?? 0))})` });
  }
  return findings;
}

/** Checks the page: the policy in its meta tag and the sources of its scripts, styles and links. */
export function checkPage(html) {
  const findings = [];
  const meta = /http-equiv=["']Content-Security-Policy["']\s+content=(?:"([^"]*)"|'([^']*)')/iu.exec(html);
  const policy = meta?.[1] ?? meta?.[2];
  if (policy === undefined) return [{ rule: 'csp-missing', file: 'index.html', detail: 'the page has no content security policy' }];
  const directives = new Map(policy.split(';').map((part) => part.trim().split(/\s+/u)).filter((parts) => parts[0] !== undefined && parts[0] !== '').map(([name, ...values]) => [name, values]));
  for (const [name, values] of directives) {
    for (const value of values) {
      if (value === "'unsafe-eval'" || value === "'wasm-unsafe-eval'") findings.push({ rule: 'csp-eval', file: 'index.html', detail: `${name} allows ${value}` });
      if (value === 'blob:') findings.push({ rule: 'csp-blob', file: 'index.html', detail: `${name} allows blob:` });
      if (value === '*' || /^https?:/iu.test(value)) findings.push({ rule: 'csp-remote', file: 'index.html', detail: `${name} allows ${value}` });
    }
  }
  if (directives.get('script-src')?.join(' ') !== "'self'") findings.push({ rule: 'csp-script', file: 'index.html', detail: "script-src is not exactly 'self'" });
  if (directives.get('worker-src')?.join(' ') !== "'self'") findings.push({ rule: 'csp-worker', file: 'index.html', detail: "worker-src is not exactly 'self'" });
  for (const match of html.matchAll(/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)=["']((?:https?:)?\/\/[^"']*)["']/giu)) findings.push({ rule: 'page-remote', file: 'index.html', detail: `the page loads ${match[1] ?? ''}` });
  return findings;
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]));
}

/** Reads a build directory and scans it; `bytes` counts scripts, styles, fonts and everything else in it. */
export function scanDirectory(directory) {
  const paths = walk(directory);
  const files = paths.map((path) => ({ path: relative(directory, path).split(sep).join('/'), text: /\.(?:js|mjs|cjs|css|html)$/iu.test(path) ? readFileSync(path, 'utf8') : '', bytes: statSync(path).size }));
  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  const page = files.find((file) => file.path === 'index.html');
  const findings = [...scanFiles(files), ...(page === undefined ? [{ rule: 'page-missing', file: 'index.html', detail: 'the output has no index.html' }] : checkPage(page.text))];
  if (bytes > MAX_RENDERER_BYTES) findings.push({ rule: 'size', file: '.', detail: `the output is ${String(bytes)} bytes, over the budget of ${String(MAX_RENDERER_BYTES)}` });
  return { findings, files: files.length, bytes };
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const directory = resolve(process.argv[2] ?? join(root, 'out', 'renderer'));
  let report;
  try {
    report = scanDirectory(directory);
  } catch (error) {
    console.error(`cannot read ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  for (const finding of report.findings) console.error(`${finding.rule}: ${finding.file}: ${finding.detail}`);
  if (report.findings.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(`renderer bundle ok: ${String(report.files)} files, ${String(Math.round(report.bytes / 1024))} KB`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
