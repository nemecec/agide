// Manual measurement of the Markdown extraction of notes (0044 section 4.10). It is no test and no part of any default command:
// on a loaded machine its times say little, so run it on an idle one. It prints, for each shape of `markdownShapes.ts`, the time
// of `extractNoteFacts` at 2,500 and 10,000 characters (the size limit of mdast) and marks the texts that mdast reads whole;
// within that limit mdast grows faster than the text on some shapes, which the bounds of `withinMdastBounds` cap. Then a random
// search composes texts of 10,000 characters from the pieces of every shape and times those within the bounds.
// Usage: node scripts/markdownTimes.mjs [texts within the bounds for the random search]   (default 2000)
// Each time is the fastest of five runs. The exit code is 1 when a text within the bounds takes more than the target of 0.3 s.
import { join } from 'node:path';
import { createServer } from 'vite';

const wanted = Number(process.argv[2] ?? 2000);
if (!Number.isInteger(wanted) || wanted < 0) throw new Error('the first argument is the number of texts within the bounds to search');
const TARGET_MS = 300;

const PIECES = ['[a](', '[a][', '[a]:', '[', ']', '](', ')', '`', '``', '```', '[`', '`a', '![a](', '<a:', '<a ', 'http://', '\\[&amp;', '*a ', '_b ', '~c ', '**a ', '*b* ', '| x ', '| x | y |\n', '|---|---|\n', 'words and [a link](https://b.example/) ', 'word ', '  ', '    ', '- ', '> ', '1. ', '* ', '+ ', '# a ', '## ', '#', ' \t', 'a\n', '-\n', '=\n', '===\n', '---\n', '- [ ] [t](agide:task/t1) text\n', '```\n', '\n', '\n\n', '[a](h)', 'www.a.example ', '<div>\n', '    code\n', '- - - - a\n', '> > > > a\n', '> - a\n', 'a', 'b c ', '"', "'", '(', '<', '>', '!', '\\'];

/** A small deterministic generator, so a text can be made again from its seed. */
function random(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

/** A text of `size` characters from a few pieces, each with a random weight, in runs of random length. */
function composed(seed, size) {
  const next = random(seed);
  const chosen = Array.from({ length: 2 + Math.floor(next() * 6) }, () => PIECES[Math.floor(next() * PIECES.length)]);
  const weights = chosen.map(() => next() ** 2 + 0.01);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const longest = 1 + Math.floor(next() * 12);
  let text = '';
  while (text.length < size) {
    let pick = next() * total;
    let index = 0;
    while (pick > weights[index]) pick -= weights[index++];
    text += chosen[index].repeat(1 + Math.floor(next() * longest));
  }
  return text.slice(0, size);
}

function fastest(work) {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    work();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', server: { middlewareMode: true, hmr: false, watch: null } });
let over = 0;
try {
  const notes = join(import.meta.dirname, '..', 'src', 'core', 'notes');
  const { extractNoteFacts, withinMdastBounds, MDAST_MAX_CHARS } = await server.ssrLoadModule(join(notes, 'mdastFacts.ts'));
  const { markdownShapes } = await server.ssrLoadModule(join(notes, 'markdownShapes.ts'));
  const small = markdownShapes(MDAST_MAX_CHARS / 4);
  const large = markdownShapes(MDAST_MAX_CHARS);
  console.log(`| Shape | ${String(MDAST_MAX_CHARS / 4)} | ${String(MDAST_MAX_CHARS)} |`);
  console.log('|---|---|---|');
  const cell = (text) => {
    const ms = fastest(() => extractNoteFacts(text));
    if (withinMdastBounds(text) && ms > TARGET_MS) over += 1;
    return `${ms.toFixed(1)}${withinMdastBounds(text) ? ' m' : ''}`;
  };
  for (const name of Object.keys(small)) console.log(`| ${name} | ${cell(small[name])} | ${cell(large[name])} |`);

  const found = [];
  let tried = 0;
  for (let seed = 1; found.length < wanted; seed += 1) {
    tried += 1;
    const text = composed(seed, MDAST_MAX_CHARS);
    if (withinMdastBounds(text)) found.push({ seed, ms: fastest(() => extractNoteFacts(text)) });
  }
  found.sort((a, b) => b.ms - a.ms);
  over += found.filter((entry) => entry.ms > TARGET_MS).length;
  if (found.length > 0) {
    console.log(`\nrandom search: ${String(tried)} texts tried, ${String(found.length)} within the bounds, median ${found[Math.floor(found.length / 2)].ms.toFixed(1)} ms`);
    for (const { seed, ms } of found.slice(0, 5)) console.log(`seed ${String(seed)}: ${ms.toFixed(1)} ms, ${JSON.stringify(composed(seed, 80))}`);
  }
  console.log(`\ntexts within the bounds above ${String(TARGET_MS)} ms: ${String(over)}`);
} finally {
  await server.close();
}
process.exitCode = over > 0 ? 1 : 0;
