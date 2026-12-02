import { describe, expect, it } from 'vitest';
import { symbolHitSchema } from '../review/schemas';
import { EDITOR_LIMITS } from './limits';
import { enclosingSymbol } from './symbols';

/**
 * The fixtures are one text per language. `§` stands for a backtick and `¤{` for a dollar sign and a brace, which a
 * template literal of this file cannot hold. A needle names the line to select; the expectation names the declaration
 * line by its own text.
 */
const source = (text: string): string => text.replace(/^\n/u, '').replaceAll('§', '`').replaceAll('¤{', '${');
const lineOf = (text: string, needle: string): number => {
  const found = text.split('\n').flatMap((line, index) => (line.includes(needle) ? [index + 1] : []));
  if (found.length !== 1) throw new Error(`the needle "${needle}" is on ${String(found.length)} lines`);
  return found[0]!;
};

type Expected = readonly [kind: string, name: string, declaration: string] | undefined;

/** Selects the line of each needle and expects the hit, or none. */
function check(text: string, language: string, table: readonly (readonly [needle: string, expected: Expected])[]): void {
  for (const [needle, expected] of table) {
    const hit = enclosingSymbol(text, lineOf(text, needle), language);
    const expectation = expected === undefined ? undefined : { kind: expected[0], name: expected[1], line: lineOf(text, expected[2]), how: 'lexical' };
    expect(hit, `the symbol around the line with "${needle}"`).toEqual(expectation);
    if (hit !== undefined) expect(symbolHitSchema.safeParse(hit).success, `the hit for "${needle}" passes the schema of the store`).toBe(true);
  }
}

const TYPESCRIPT = source(String.raw`
import { x } from 'y';

/**
 * function fake() {
 *   docline and a backtick § that no template closes
 */
export class Widget extends Base {
  private cache = new Map();

  constructor(private readonly deps: Deps) {
    super();
    this.mark1();
  }

  async load(
    id: string,
    options: Options = {},
  ): Promise<Result> {
    // it's a comment with a quote and a backtick §
    const text = "function inString() {";
    if (id) {
      return this.mark2(id);
    }
    const template = §
      function inTemplate() {
         ¤{this.mark3()}
    §;
  }

  @Input() name = '';

  position(): { x: number; y: { z: number } } {
    return this.mark17();
  }
  @HostListener('window:resize', ['$event'])
  onResize(event: Event) {
    this.mark9();
  }

  handlers = {
    onClick(event: Event) {
      this.mark4();
    },
    onKey: (event: KeyboardEvent) => {
      this.mark5();
    },
    plain: function () {
      this.mark6();
    },
  };

  static readonly build = (a: number) => {
    return mark11(a);
  };
}

export const compute = async (a: number, b: number): Promise<number> => {
  const regexp = /§/;
  return mark7(a + b);
};

function later() {
  const u = §¤{ "§" }
function fake() {§;
  mark16();
}

function top() {
  describe('x', function () {
    it('works', () => {
      mark8();
    });
  });
  const t = §x ¤{ §inner ¤{y}§ } ¤{ { b: 1 }.b } function fake() {§;
  mark12();
}

@Component({
  selector: 'a', mark10
})
export class Decorated {}

type Pair<T> = {
  first: T; mark13
};
interface Port {
  call(): void; mark14
}
const lone = 1; mark15
`);

describe('enclosingSymbol in TypeScript and JavaScript', () => {
  it('names the declaration that encloses the line, with the kind and the line of its head', () => {
    check(TYPESCRIPT, 'typescript', [
      ['this.mark1()', ['method', 'constructor', 'constructor(private']],
      ['this.mark2(id)', ['method', 'load', 'async load(']],
      ['id: string,', ['method', 'load', 'async load(']],
      ['this.mark3()', ['method', 'load', 'async load(']],
      ['this.mark9()', ['method', 'onResize', 'onResize(event: Event)']],
      ['this.mark17()', ['method', 'position', 'position(): {']],
      ['this.mark4()', ['method', 'onClick', 'onClick(event: Event) {']],
      ['this.mark5()', ['method', 'onKey', 'onKey: (event']],
      ['this.mark6()', ['method', 'plain', 'plain: function']],
      ['mark11(a)', ['method', 'build', 'static readonly build']],
      ['mark7(a + b)', ['function', 'compute', 'export const compute']],
      ['mark8()', ['function', 'top', 'function top()']],
      ['mark12()', ['function', 'top', 'function top()']],
      ['mark16();', ['function', 'later', 'function later()']],
      ['first: T;', ['type', 'Pair', 'type Pair<T>']],
      ['call(): void;', ['interface', 'Port', 'interface Port']],
    ]);
  });

  it('names a declaration that is selected itself', () => {
    check(TYPESCRIPT, 'typescript', [['export class Widget', ['class', 'Widget', 'export class Widget']]]);
  });

  it('takes no declaration from a comment, a string, a template or a regular expression, and none at the top level', () => {
    check(TYPESCRIPT, 'typescript', [
      ['docline', undefined],
      ['mark10', undefined],
      ['mark15', undefined],
    ]);
  });

  it('reads the same text with Windows line ends and as JavaScript', () => {
    const text = 'function a() {\r\n  if (x) {\r\n    mark();\r\n  }\r\n}\r\n';
    check(text, 'typescript', [['mark();', ['function', 'a', 'function a()']]]);
    check(text, 'javascript', [['mark();', ['function', 'a', 'function a()']]]);
  });

  it('names the enum, the namespace and the abstract class of an exported declaration', () => {
    const text = 'export const enum Mode {\n  A, markA\n}\ndeclare namespace Util {\n  const x: number; markB\n}\nexport default abstract class Base {\n  x = 1; markC\n}\n';
    check(text, 'typescript', [
      ['markA', ['enum', 'Mode', 'enum Mode']],
      ['markB', ['module', 'Util', 'namespace Util']],
      ['markC', ['class', 'Base', 'class Base']],
    ]);
  });
});

const KOTLIN = source(String.raw`
package a

/** fun fake() { */
/* outer /* inner */ still a comment with a raw string """ */
@Singleton
class Service(
    private val repo: Repo,
) : Base() {
    // a line comment with a raw string """
    private val text = """
        fun inRawString() {
    """

    companion object {
        const val X = markK1
    }

    @Transactional
    override suspend fun <T> Foo<T>.load(
        id: String,
    ): Result {
        val s = "fun inString() { ¤{markK2()}"
        when (id) {
            "a" -> {
                markK3()
            }
        }
    }

    @JvmStatic fun annotated() {
        markK8()
    }

    private fun §weird name§() {
        markK4()
    }
}

enum class Mode {
    A, markK7
}
object Registry {
    val x = markK5()
}
interface Port {
    val y: Int get() { return markK6 }
}
`);

describe('enclosingSymbol in Kotlin', () => {
  it('names functions, classes, objects, interfaces and enums by indentation, through strings and annotations', () => {
    check(KOTLIN, 'kotlin', [
      ['markK1', ['object', 'Companion', 'companion object']],
      ['markK2()', ['function', 'load', 'override suspend fun']],
      ['markK3()', ['function', 'load', 'override suspend fun']],
      ['markK8()', ['function', 'annotated', '@JvmStatic fun annotated']],
      ['markK4()', ['function', 'weird name', 'private fun §weird name§'.replaceAll('§', '`')]],
      ['markK7', ['enum', 'Mode', 'enum class Mode']],
      ['markK5()', ['object', 'Registry', 'object Registry']],
      ['markK6', ['interface', 'Port', 'interface Port']],
    ]);
  });

  it('takes no declaration from a comment or a raw string', () => {
    check(KOTLIN, 'kotlin', [['fun inRawString', ['class', 'Service', 'class Service(']]]);
  });
});

const RUST = source(String.raw`
//! fn fake() {}
use std::fmt;

/// pub fn doc_fake() {
/* a /* nested */ block with a quote " still open */
pub struct Parser<'a> {
    input: &'a str, // markR1
}

impl<'a, T: Clone> Parser<'a> where T: Debug {
    const ID: u8 = 1; // markR5
    pub async fn parse_hunk<'b>(
        &mut self,
        input: &'b str,
    ) -> Result<Hunk, Error> {
        // the lifetime 'a and a quote " in a comment
        let c = '{';
        let s = "fn in_string() {";
        let raw = r#"
            a quote " alone
            fn in_raw() {
        "#;
        match x {
            Some(v) => {
                markR2();
            }
        }
    }
}

impl fmt::Display for Parser<'_> {
    const NAME: &str = "x"; // markR3
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        markR7()
    }
}

mod inner {
    type Alias = u8; // markR6
    pub(crate) trait Shape {
        const ZERO: f64 = 0.0; // markR4
    }
    extern "C" fn callback() {
        markR8();
    }
}
`);

describe('enclosingSymbol in Rust', () => {
  it('names functions, structs, impl blocks, traits and modules', () => {
    check(RUST, 'rust', [
      ['markR1', ['struct', 'Parser', 'pub struct Parser']],
      ['markR2()', ['function', 'parse_hunk', 'pub async fn parse_hunk']],
      ['markR5', ['impl', "Parser<'a>", 'impl<']],
      ['markR3', ['impl', "fmt::Display for Parser<'_>", 'impl fmt::Display']],
      ['markR7()', ['function', 'fmt', 'fn fmt(']],
      ['markR6', ['module', 'inner', 'mod inner']],
      ['markR4', ['trait', 'Shape', 'pub(crate) trait Shape']],
      ['markR8()', ['function', 'callback', 'extern "C" fn callback']],
    ]);
  });

  it('takes no declaration from a doc comment, a string, a raw string or a character', () => {
    check(RUST, 'rust', [['fn in_raw()', ['function', 'parse_hunk', 'pub async fn parse_hunk']]]);
  });
});

const JAVA = source(String.raw`
package a;

/**
 * public void fake() {
 */
@Entity
public class Order<T> extends Base implements Foo {
    private final String text = """
        public void inTextBlock() {
        """;

    @Override
    public synchronized <R> List<R> find(
            String id,
            int limit) throws IOException {
        String s = "void inString() {";
        synchronized (this) {
            if (limit > 0) {
                markJ1();
            }
        }
        new Thread() {
            private int counter = 0; // markJ9 and a text block """
            public void run() {
                markJ2();
            }
        };
    }

    public Order(int x) {
        markJ3();
    }

    Order(String x) {
        markJ8();
    }

    @Override public String toString() { return "x"; }
    static int count()
    {
        return markJ4;
    }

    public enum Mode {
        A, B; // markJ5
    }
}

interface Port {
    String NAME = "x"; // markJ6
}

record Point(int x, int y) {
    int sum() {
        return markJ7;
    }
}
`);

describe('enclosingSymbol in Java', () => {
  it('names classes, interfaces, enums, records and methods with modifiers or a return type', () => {
    check(JAVA, 'java', [
      ['markJ1()', ['method', 'find', 'public synchronized <R>']],
      ['markJ2()', ['method', 'run', 'public void run()']],
      ['markJ9', ['method', 'find', 'public synchronized <R>']],
      ['markJ3()', ['method', 'Order', 'public Order(int x)']],
      ['markJ4', ['method', 'count', 'static int count()']],
      ['markJ5', ['enum', 'Mode', 'public enum Mode']],
      ['markJ6', ['interface', 'Port', 'interface Port']],
      ['markJ7', ['method', 'sum', 'int sum()']],
    ]);
  });

  it('does not take a constructor without a modifier as a method head, and names the class instead', () => {
    check(JAVA, 'java', [['markJ8()', ['class', 'Order', 'public class Order<T>']]]);
  });

  it('takes no declaration from a comment, a string or a text block', () => {
    check(JAVA, 'java', [['public void inTextBlock()', ['class', 'Order', 'public class Order<T>']]]);
  });
});

const PYTHON = source(String.raw`
import os

# def fake():
class Parser(Base):
    """
    def in_docstring(self):
    """

    @property
    def value(self):
        return 1

    async def parse(
        self,
        text: str,
    ) -> Hunk:
        s = 'def in_string():'
        # it's a comment that closes no quote '''
        for line in text:
            if line:
                markP1()
        return markP2

def top():
    markP4()

x = 1  # markP5
`);

describe('enclosingSymbol in Python', () => {
  it('names the def or class that is less indented than the line, through docstrings and strings', () => {
    check(PYTHON, 'python', [
      ['markP1()', ['function', 'parse', 'async def parse(']],
      ['markP2', ['function', 'parse', 'async def parse(']],
      ['markP4()', ['function', 'top', 'def top()']],
      ['markP5', undefined],
      ['def in_docstring', ['class', 'Parser', 'class Parser(Base)']],
    ]);
  });

  it('gives a blank line between methods the class, and a blank line after a function the module', () => {
    const lines = PYTHON.split('\n');
    const between = lines.findIndex((line) => line.includes('return 1')) + 2;
    expect(enclosingSymbol(PYTHON, between, 'python')?.name, 'a blank line between two methods').toBe('Parser');
    const after = lines.findIndex((line) => line.includes('return markP2')) + 2;
    expect(enclosingSymbol(PYTHON, after, 'python'), 'a blank line after the last line of a function, before the next def').toBeUndefined();
  });
});

const SHELL = source(String.raw`
#!/usr/bin/env bash
# function fake() {
set -eu

build() {
  local x="function inString() {"
  # it's a comment with a quote
  y=$((a<<b))
  z=$(( a << b ))
  n=$((1 + 2)); cat <<DOC
function inDoc() {
DOC
  if [ -f x ]; then
    markS1
  fi
  cat <<EOF
function inHeredoc() {
  markS2
EOF
}

function deploy {
  markS3
}

other ()
{
  markS4
}
markS5
`);

describe('enclosingSymbol in shell', () => {
  it('names functions written with name() or function name, through strings and heredocs', () => {
    check(SHELL, 'shell', [
      ['markS1', ['function', 'build', 'build() {']],
      ['markS2', ['function', 'build', 'build() {']],
      ['function inDoc', ['function', 'build', 'build() {']],
      ['markS3', ['function', 'deploy', 'function deploy']],
      ['markS4', ['function', 'other', 'other ()']],
      ['markS5', undefined],
      ['function inHeredoc', ['function', 'build', 'build() {']],
    ]);
  });
});

const MARKDOWN = source(String.raw`
---
title: x
---

# Title

Intro mdS1

## Install

§§§sh
# not a heading
npm install mdS2
§§§

Setext
------

text under setext mdS3

### Deep ###

mdS4
`);

describe('enclosingSymbol in Markdown', () => {
  it('names the nearest heading above the line, ATX or underlined, and skips fenced code and front matter', () => {
    check(MARKDOWN, 'markdown', [
      ['Intro mdS1', ['heading', 'Title', '# Title']],
      ['npm install mdS2', ['heading', 'Install', '## Install']],
      ['# not a heading', ['heading', 'Install', '## Install']],
      ['mdS3', ['heading', 'Setext', 'Setext']],
      ['mdS4', ['heading', 'Deep', '### Deep ###']],
      ['title: x', undefined],
    ]);
  });
});

const YAML = source(String.raw`
# comment: not a key
name: ci
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Test
        run: |
          pnpm install
          # a comment inside the script

          pnpm test
            key: looks-like-yaml
              deepmark
        env:
          CI: true
  deploy:
    needs: build
list:
  - one
  - two
`);

describe('enclosingSymbol in YAML', () => {
  it('names the chain of parent keys, through list items, block scalars and comments', () => {
    check(YAML, 'yaml', [
      ['uses: actions', ['key', 'jobs.build.steps', 'steps:']],
      ['pnpm install', ['key', 'jobs.build.steps.run', 'run: |']],
      ['# a comment inside', ['key', 'jobs.build.steps.run', 'run: |']],
      ['deepmark', ['key', 'jobs.build.steps.run', 'run: |']],
      ['CI: true', ['key', 'jobs.build.steps.env', 'env:']],
      ['needs: build', ['key', 'jobs.deploy', 'deploy:']],
      ['- two', ['key', 'list', 'list:']],
      ['branches: [main]', ['key', 'on.push', 'push:']],
      ['name: ci', undefined],
      ['# comment: not a key', undefined],
    ]);
  });

  it('gives a blank line inside a block scalar the key of the scalar', () => {
    const blank = YAML.split('\n').findIndex((line) => line.includes('a comment inside')) + 2;
    expect(enclosingSymbol(YAML, blank, 'yaml')?.name, 'a blank line in the script').toBe('jobs.build.steps.run');
  });
});

describe('enclosingSymbol limits', () => {
  const MINIFIED_CHARS = 1_000_000;
  const TIME_LIMIT_MS = 3_000;
  const fill = (unit: string): string => unit.repeat(Math.ceil(MINIFIED_CHARS / unit.length));
  const below = 'function after() {\n  const value = 1;\n}\n';

  it.each([
    ['divisions', 'x=a/b,'],
    ['regular expression literals', 'x=(/a/),'],
    ['regular expression starts that never close', '(/['],
    ['quotes and braces', "f('{',\"}\");"],
  ])('reads a line of a million characters of %s above the line in time that grows with the length', (_name, unit) => {
    const text = `${fill(unit)}\n${below}`;
    const started = performance.now();
    const hit = enclosingSymbol(text, 3, 'typescript');
    const elapsed = performance.now() - started;
    expect(hit?.name, 'the function below the long line is still found').toBe('after');
    expect(elapsed, 'milliseconds for the long line; a rule that reads the line again at every slash takes minutes').toBeLessThan(TIME_LIMIT_MS);
  });

  it.each([
    ['kotlin', 'val x = a / b\n'],
    ['java', 'int x = a / b;\n'],
    ['rust', 'let x = a / b;\n'],
    ['python', 'x = a / b\n'],
    ['shell', 'x=$((a/b))\n'],
  ])('reads a line of a million characters in %s in time that grows with the length', (language, unit) => {
    const head: Record<string, string> = { kotlin: 'fun after() {\n  val v = 1\n}\n', java: 'class A {\n  int after() {\n    return 1;\n  }\n}\n', rust: 'fn after() {\n  let v = 1;\n}\n', python: 'def after():\n  v = 1\n', shell: 'after() {\n  v=1\n}\n' };
    const long = fill(unit.trimEnd()).replaceAll('\n', ' ');
    const text = `${long}\n${head[language]!}`;
    const line = text.split('\n').findIndex((row) => /\b(?:v|return 1)\b/u.test(row) && row.length < 40) + 1;
    const started = performance.now();
    const hit = enclosingSymbol(text, line, language);
    const elapsed = performance.now() - started;
    expect(hit?.name, 'the declaration below the long line is found').toBe('after');
    expect(elapsed, 'milliseconds for the long line').toBeLessThan(TIME_LIMIT_MS);
  });

  it.each([
    ['a TypeScript arrow constant with unbalanced calls', 'typescript', 'const x: T ' + '=('.repeat(100_000)],
    ['a Kotlin function with many type argument lists', 'kotlin', 'fun ' + '<a> '.repeat(50_000)],
  ])('does not read the declaration patterns over the head of %s, as the selected line or as a candidate above one', (_name, language, long) => {
    const call = language === 'kotlin' ? 'mark()' : 'mark();';
    const wrap = language === 'kotlin' ? 'fun outer() {\n' : 'function outer() {\n';
    const asSelected = `${wrap}  ${long}\n}\n`;
    const asCandidate = `${long}\n  ${call}\n`;
    const started = performance.now();
    const selected = enclosingSymbol(asSelected, 2, language);
    const candidate = enclosingSymbol(asCandidate, 2, language);
    const elapsed = performance.now() - started;
    expect(selected?.name, 'the function around the long line is still found').toBe('outer');
    expect(candidate, 'a head that long is no declaration').toBeUndefined();
    expect(elapsed, 'milliseconds; a pattern that scans on at every opening takes seconds to minutes').toBeLessThan(TIME_LIMIT_MS);
  });

  it('gives no symbol for a text over the size at which highlighting stops, and one just under it', () => {
    const body = (filler: number): string => `// ${' '.repeat(filler)}\nfunction near() {\n  mark();\n}\n`;
    const under = body(EDITOR_LIMITS.highlightMaxBytes - 200);
    const over = body(EDITOR_LIMITS.highlightMaxBytes + 1);
    expect(under.length, 'the text under the size').toBeLessThanOrEqual(EDITOR_LIMITS.highlightMaxBytes);
    expect(over.length, 'the text over the size').toBeGreaterThan(EDITOR_LIMITS.highlightMaxBytes);
    expect(enclosingSymbol(under, lineOf(under, 'mark();'), 'typescript')?.name, 'a text under the size is read').toBe('near');
    expect(enclosingSymbol(over, lineOf(over, 'mark();'), 'typescript'), 'a text over the size has no symbol').toBeUndefined();
    const prose = `# Title\n\n${'x'.repeat(EDITOR_LIMITS.highlightMaxBytes)}\n\ntext\n`;
    expect(enclosingSymbol(prose, 5, 'markdown'), 'the size limit holds for Markdown too').toBeUndefined();
  });

  it('scans at most the limit of lines above the line', () => {
    const filler = Array.from({ length: EDITOR_LIMITS.symbolScanLines - 1 }, () => '  step();').join('\n');
    const within = `function far() {\n${filler}\n  mark();\n}\n`;
    expect(enclosingSymbol(within, lineOf(within, 'mark();'), 'typescript')?.name, 'the head is exactly the limit above').toBe('far');
    const beyond = `function far() {\n${filler}\n  step();\n  mark();\n}\n`;
    expect(enclosingSymbol(beyond, lineOf(beyond, 'mark();'), 'typescript'), 'one line further and the head is out of reach').toBeUndefined();
  });

  it('has no hit for a language without a rule, a line outside the text, or a line that is not a whole number', () => {
    const text = 'function a() {\n  b();\n}\n';
    expect(enclosingSymbol(text, 2, 'json'), 'JSON has no rule').toBeUndefined();
    expect(enclosingSymbol(text, 2, 'plaintext'), 'plain text has no rule').toBeUndefined();
    expect(enclosingSymbol(text, 0, 'typescript'), 'line 0').toBeUndefined();
    expect(enclosingSymbol(text, 99, 'typescript'), 'a line after the text').toBeUndefined();
    expect(enclosingSymbol(text, 1.5, 'typescript'), 'a fraction').toBeUndefined();
  });

  it('cuts a long name at the limit of the schema without splitting a character', () => {
    const name = `${'a'.repeat(299)}😀tail`;
    const hit = enclosingSymbol(`## ${name}\n\ntext\n`, 3, 'markdown');
    expect(hit?.name.length, 'at most 300 code units').toBeLessThanOrEqual(300);
    expect(symbolHitSchema.safeParse(hit).success, 'the schema accepts the cut name').toBe(true);
  });

  it('has no hit for a heading with no text or a key with an empty name', () => {
    expect(enclosingSymbol('#\n\ntext\n', 3, 'markdown'), 'a heading mark alone').toBeUndefined();
    expect(enclosingSymbol('"": \n  child: 1\n', 2, 'yaml'), 'an empty quoted key').toBeUndefined();
  });
});
