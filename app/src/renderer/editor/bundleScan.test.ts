import { describe, expect, it } from 'vitest';

interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly detail: string;
}
interface Scan {
  scanFiles(files: readonly { path: string; text: string }[]): Finding[];
  checkPage(html: string): Finding[];
  MAX_RENDERER_BYTES: number;
}

// The script is plain JavaScript that the command line runs; the test loads it by URL so the typecheck of the renderer does not need its types.
const scan = (await import(/* @vite-ignore */ new URL('../../../scripts/check-renderer-bundle.mjs', import.meta.url).href)) as Scan;

const script = (text: string, path = 'assets/index-abc.js') => scan.scanFiles([{ path, text }]);
const rules = (findings: readonly Finding[]) => findings.map((finding) => finding.rule);
const POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; worker-src 'self'";
const page = (policy = POLICY, extra = '') => `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}" />${extra}</head><body></body></html>`;

describe('the scan of the renderer output for code that is built at run time', () => {
  it('passes a script that builds nothing', () => {
    expect(script('const a = 1; function f() { return a + 1 } export { f };'), 'plain code').toEqual([]);
  });

  it('finds new Function, however it is spaced', () => {
    expect(rules(script('const f = new Function("a", "return a");')), 'tight').toEqual(['new-function']);
    expect(rules(script('const f = new  Function ("return 1");')), 'spaced').toEqual(['new-function']);
  });

  it('finds an eval call and not a method or a word that ends in eval', () => {
    expect(rules(script('eval("1 + 1");')), 'a call').toEqual(['eval-call']);
    expect(rules(script('x = 1; eval ("2")')), 'a spaced call').toEqual(['eval-call']);
    expect(script('const e = { eval(x) {} }; e.eval(1); retrieval(2); const evaluate = 1;'), 'a method, a longer name and a declaration text').toEqual([]);
  });

  it('finds the indirect forms of eval that a minifier writes', () => {
    expect(rules(script('(0,eval)("1 + 1");')), 'a comma expression').toEqual(['eval-indirect']);
    expect(rules(script('x = ( 0 , eval ) ("2")')), 'a spaced comma expression').toEqual(['eval-indirect']);
    expect(rules(script('globalThis.eval("1")')), 'globalThis').toEqual(['eval-indirect']);
    expect(rules(script('window . eval ("1")')), 'window').toEqual(['eval-indirect']);
    expect(rules(script('self.eval(code)')), 'self').toEqual(['eval-indirect']);
    expect(script('const e = { eval(x) {} }; obj.eval(1); const f = [0, evaluate]; window.evaluate(1);'), 'a method of another object and longer names').toEqual([]);
  });

  it('finds a call of Function that has code in it and lets the feature test of a library with an empty string pass', () => {
    expect(rules(script('const f = Function("return this")();')), 'code in a string').toEqual(['function-call']);
    expect(rules(script('try { return Function(`return 1`), !0 } catch {}')), 'a template string with code').toEqual(['function-call']);
    expect(script('try{return Function(``),!0}catch{return!1}'), 'an empty template string').toEqual([]);
    expect(script('Function("")'), 'an empty string').toEqual([]);
    expect(script('const g = typeof Function === "function"'), 'a mention without a call').toEqual([]);
  });

  it('finds code run from a string by a timer', () => {
    expect(rules(script('setTimeout("alert(1)", 10)')), 'setTimeout').toEqual(['string-timer']);
    expect(rules(script('setInterval(`go()`, 10)')), 'setInterval').toEqual(['string-timer']);
    expect(script('setTimeout(() => go(), 10)'), 'a function').toEqual([]);
  });

  it('finds modules and workers from another origin', () => {
    expect(rules(script('import("https://cdn.example/x.js")')), 'a dynamic import').toEqual(['remote-module']);
    expect(rules(script('import x from"http://example/x.js"')), 'a static import').toEqual(['remote-module']);
    expect(rules(script('importScripts("//cdn.example/x.js")')), 'importScripts with a protocol-relative URL').toEqual(['remote-module']);
    expect(rules(script('new Worker("https://example/w.js")')), 'a worker').toEqual(['remote-module']);
    expect(script('const doc = "see https://example.com/docs for details"; import("./local.js")'), 'a URL in a string and a local import').toEqual([]);
  });

  it('finds a worker from a blob or data URL', () => {
    expect(rules(script('new Worker("blob:x")')), 'blob').toEqual(['blob-or-data-worker']);
    expect(rules(script('new SharedWorker(`data:text/javascript;base64,AAAA`)')), 'data').toEqual(['blob-or-data-worker']);
    expect(script('new Worker(new URL("./w.js", import.meta.url), { type: "module" })'), 'a worker file of the build').toEqual([]);
  });

  it('finds WebAssembly use and a wasm file but not a mention', () => {
    expect(rules(script('WebAssembly.instantiate(bytes)')), 'instantiate').toEqual(['webassembly']);
    expect(rules(script('await WebAssembly . compile(bytes)')), 'compile').toEqual(['webassembly']);
    expect(script('const note = "the advanced diff uses WebAssembly in a later release"'), 'a mention').toEqual([]);
    expect(rules(scan.scanFiles([{ path: 'assets/x.wasm', text: '' }])), 'a file').toEqual(['wasm-file']);
  });

  it('finds the files of a language service of Monaco', () => {
    for (const path of ['assets/ts.worker-abc.js', 'assets/css.worker-abc.js', 'assets/html.worker-abc.js', 'assets/tsMode-abc.js', 'assets/cssMode-abc.js', 'assets/htmlMode-abc.js']) {
      expect(rules(scan.scanFiles([{ path, text: '' }])), path).toEqual(['language-service-worker']);
    }
    for (const path of ['assets/editor.worker-abc.js', 'assets/json.worker-abc.js', 'assets/css-abc.js', 'assets/html-abc.js', 'assets/typescript-abc.js']) {
      expect(scan.scanFiles([{ path, text: '' }]), `${path} is the editor worker, the JSON worker or a Monarch tokenizer`).toEqual([]);
    }
  });

  it('reads only scripts for code rules and finds a remote address in a stylesheet', () => {
    expect(scan.scanFiles([{ path: 'assets/a.css', text: 'a { content: "new Function(1)" }' }]), 'code in a stylesheet is text').toEqual([]);
    expect(rules(scan.scanFiles([{ path: 'assets/a.css', text: '@import url(https://fonts.example/a.css);' }])), 'a remote import').toEqual(['remote-style']);
    expect(rules(scan.scanFiles([{ path: 'assets/a.css', text: '.a { background: url("//cdn.example/a.png") }' }])), 'a protocol-relative image').toEqual(['remote-style']);
    expect(scan.scanFiles([{ path: 'assets/a.css', text: '@font-face { src: url(./codicon.ttf) }' }]), 'a font of the build').toEqual([]);
  });

  it('names the file and the line of a finding', () => {
    const [finding] = script('a\nb\nconst f = new Function("x")', 'assets/main.js');
    expect(finding, 'where').toMatchObject({ rule: 'new-function', file: 'assets/main.js' });
    expect(finding?.detail, 'the line').toContain('line 3');
  });
});

describe('the check of the page', () => {
  it('passes the policy of the app', () => {
    expect(scan.checkPage(page()), 'the shipped policy').toEqual([]);
  });

  it('finds a page without a policy', () => {
    expect(rules(scan.checkPage('<html></html>')), 'none').toEqual(['csp-missing']);
  });

  it('finds eval, wasm eval, blob and remote sources in any directive', () => {
    expect(rules(scan.checkPage(page(POLICY.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'")))), 'unsafe-eval').toContain('csp-eval');
    expect(rules(scan.checkPage(page(POLICY.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")))), 'wasm-unsafe-eval').toContain('csp-eval');
    expect(rules(scan.checkPage(page(POLICY.replace("worker-src 'self'", "worker-src 'self' blob:")))), 'blob').toContain('csp-blob');
    expect(rules(scan.checkPage(page(POLICY.replace("img-src 'self' data:", 'img-src https://cdn.example')))), 'a remote image source').toContain('csp-remote');
    expect(rules(scan.checkPage(page(POLICY.replace("style-src 'self' 'unsafe-inline'", 'style-src *')))), 'a wildcard').toContain('csp-remote');
  });

  it('requires script-src and worker-src to be exactly self', () => {
    expect(rules(scan.checkPage(page(POLICY.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")))), 'script-src with inline').toContain('csp-script');
    expect(rules(scan.checkPage(page(POLICY.replace('; worker-src \'self\'', '')))), 'no worker-src').toContain('csp-worker');
    expect(rules(scan.checkPage(page(POLICY.replace("worker-src 'self'", "worker-src 'self' 'none'")))), 'worker-src with more than self').toContain('csp-worker');
  });

  it('finds a script, a style or an image of the page that comes from another origin', () => {
    expect(rules(scan.checkPage(page(POLICY, '<script src="https://cdn.example/a.js"></script>'))), 'a script').toEqual(['page-remote']);
    expect(rules(scan.checkPage(page(POLICY, '<link rel="stylesheet" href="//cdn.example/a.css">'))), 'a style').toEqual(['page-remote']);
    expect(scan.checkPage(page(POLICY, '<script type="module" crossorigin src="./assets/index-abc.js"></script>')), 'a script of the build').toEqual([]);
  });

  it('keeps a size budget under which the editor and the app fit and the TypeScript worker does not', () => {
    const budget = scan.MAX_RENDERER_BYTES / (1024 * 1024);
    expect(budget, 'in megabytes: above the 5.4 of Monaco and the app, below those with the 6.8 of the TypeScript worker').toBeGreaterThan(8);
    expect(budget, 'below the size with the TypeScript worker').toBeLessThan(12);
  });
});
