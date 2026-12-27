import { describe, expect, it } from 'vitest';
import { parseShell, ShellDisputeError, ShellLimitError, ShellParseError } from './parse';

const texts = (source: string): string[][] => parseShell(source).map((command) => command.words.map((word) => word.text));

describe('shell parser', () => {
  it('splits at every command separator', () => {
    expect(texts('a; b && c || d | e & f\ng'), 'separators').toEqual([['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
  });

  it('removes quotes and escapes and joins quoted parts into one word', () => {
    expect(texts(`g'i't "pu"sh a\\ b`), 'quoting').toEqual([['git', 'push', 'a b']]);
  });

  it('finds commands inside substitutions, backticks, subshells and process substitution', () => {
    expect(texts('echo $(git push) `git push` "$(git push)"; (git push) <(git push)').filter((words) => words[0] === 'git').length, 'nested git commands').toBe(5);
  });

  it('marks words that depend on variables, globs and brace expansion as dynamic', () => {
    const [command] = parseShell('git $SUB pu* {push,fetch} "${X}" push');
    expect(command?.words.map((word) => word.dynamic), 'dynamic flags').toEqual([false, true, true, true, true, false]);
  });

  it('drops redirections and their targets', () => {
    expect(texts('git push > out.txt 2>&1 < in &> all'), 'redirections').toEqual([['git', 'push']]);
  });

  it('skips a quoted heredoc body and reads the substitutions of an unquoted one', () => {
    expect(texts("cat <<'EOF'\ngit push\nit's\nEOF\nls"), 'quoted body').toEqual([['cat'], ['ls']]);
    expect(texts('cat <<EOF\n$(git push)\nEOF').some((words) => words[0] === 'git'), 'unquoted body substitution').toBe(true);
    expect(texts('git commit -m "$(cat <<\'EOF\'\nmessage with \' quote\nEOF\n)"')[0], 'commit message heredoc').toEqual(['cat']);
  });

  it('ignores comments', () => {
    expect(texts('ls # git push'), 'comment').toEqual([['ls']]);
  });

  it('refuses text it cannot read', () => {
    for (const source of ["echo 'open", 'echo "open', 'echo $(open', 'echo `open']) {
      expect(() => parseShell(source), source).toThrow(ShellParseError);
    }
  });
});

const raw = String.raw;

describe('shell parser: quoting and expansion', () => {
  const dynamicOf = (source: string): boolean[] => parseShell(source)[0]!.words.map((word) => word.dynamic);

  it('keeps a backslash that has no meaning inside double quotes and drops one that has', () => {
    expect(texts(raw`echo "a\"b" "a\$b" "a\nb" "a\\b"`), 'double quote escapes').toEqual([['echo', 'a"b', 'a$b', raw`a\nb`, raw`a\b`]]);
  });

  it('joins a line continuation outside and inside quotes', () => {
    expect(texts('git pu\\\nsh'), 'continuation outside quotes').toEqual([['git', 'push']]);
    expect(texts('echo "a\\\nb"'), 'continuation inside quotes').toEqual([['echo', 'ab']]);
  });

  it('finds commands in backticks inside double quotes and in the body of an unquoted heredoc', () => {
    expect(texts('echo "`git push`"').some((words) => words[0] === 'git'), 'backtick in quotes').toBe(true);
    expect(texts('cat <<EOF\n`git push`\nEOF').some((words) => words[0] === 'git'), 'backtick in heredoc').toBe(true);
  });

  it('reads the commands of a parameter expansion and marks the word dynamic', () => {
    expect(texts('echo ${X:-$(git push)}').some((words) => words[0] === 'git'), 'substitution inside expansion').toBe(true);
    expect(dynamicOf('echo ${X}'), 'expansion is dynamic').toEqual([false, true]);
    expect(dynamicOf("echo ${X:-'a}b'}"), 'quoted brace inside expansion').toEqual([false, true]);
  });

  it('marks arithmetic and special parameters dynamic, and an ANSI-C string only when it holds an escape', () => {
    expect(dynamicOf('echo $((1+2))'), 'arithmetic').toEqual([false, true]);
    expect(dynamicOf('echo $1 $? $@'), 'special parameters').toEqual([false, true, true, true]);
    expect(dynamicOf(raw`echo $'plain' $'a\tb'`), 'ANSI-C').toEqual([false, false, true]);
    expect(texts("echo $'git'"), 'ANSI-C text').toEqual([['echo', 'git']]);
  });

  it('keeps a lone dollar sign as text', () => {
    expect(texts('echo a$ $'), 'lone dollar').toEqual([['echo', 'a$', '$']]);
  });

  it('refuses unbalanced and unterminated forms', () => {
    for (const source of ["echo $'open", 'echo $((1+2', 'echo ${X', "echo ${X:-'open}", 'cat <<"EOF', 'echo `a', 'echo $(echo "open)']) {
      expect(() => parseShell(source), source).toThrow(ShellParseError);
    }
  });

  it('refuses a command that is too long or nested too deeply to read', () => {
    expect(() => parseShell('a'.repeat(100_001)), 'too long').toThrow(/too long/);
    expect(() => parseShell(`${'echo $('.repeat(20)}x${')'.repeat(20)}`), 'too deep').toThrow(/nested too deeply/);
    for (const source of ['a'.repeat(100_001), '\r'.repeat(100_001), `${'echo $('.repeat(20)}x${')'.repeat(20)}`, `${'( '.repeat(101)}x${')'.repeat(101)}`]) expect(() => parseShell(source), `a limit: ${JSON.stringify(source.slice(0, 20))}`).toThrow(ShellLimitError);
  });
});

describe('shell parser: redirections and heredocs', () => {
  it('drops a here-string and its word and keeps the command', () => {
    expect(texts('git push <<< text'), 'here-string').toEqual([['git', 'push']]);
  });

  it('drops a descriptor number before a redirection but keeps a numeric argument', () => {
    expect(texts('echo 2 >out'), 'argument 2 stays').toEqual([['echo', '2']]);
    expect(texts('echo 2>out'), 'descriptor 2 goes').toEqual([['echo']]);
    expect(texts('git push &>> all'), 'append both').toEqual([['git', 'push']]);
  });

  it('ends a heredoc at its delimiter with leading tabs removed for <<-', () => {
    expect(texts('cat <<-EOF\n\tgit push\n\tEOF\nls'), 'tab stripped heredoc').toEqual([['cat'], ['ls']]);
  });

  it('reads two heredocs of one line and the commands after them', () => {
    expect(texts("cat <<A <<'B'\none\nA\nthree\nB\nls"), 'two bodies').toEqual([['cat'], ['ls']]);
  });

  it('refuses a heredoc without a closing delimiter', () => {
    expect(() => parseShell("cat <<'EOF'\nrest of the text")).toThrow(ShellParseError);
  });

  it('takes an escaped delimiter as quoting the body, so no substitution in it runs', () => {
    expect(texts('cat <<\\EOF\n$(git push)\nEOF').some((words) => words[0] === 'git'), 'escaped delimiter is quoted').toBe(false);
  });

  it('keeps a redirection without a delimiter from swallowing the next line', () => {
    expect(() => parseShell('cat <<\nls')).toThrow(ShellParseError);
  });

  it('reads the pipe-and operator and subshell parentheses as separators', () => {
    expect(texts('a |& b; (c) ; d'), 'separators').toEqual([['a'], ['b'], ['c'], ['d']]);
  });
});

describe('shell parser: words, separators and nesting', () => {
  const flags = (source: string): boolean[] => parseShell(source)[0]!.words.map((word) => word.dynamic);

  it('makes no word of a line continuation between words', () => {
    expect(texts('a \\\n  b \\\n'), 'continuation between words').toEqual([['a', 'b']]);
    expect(texts('a \\\n# b'), 'comment after a continuation').toEqual([['a']]);
    expect(texts('a b#c d'), 'number sign inside a word').toEqual([['a', 'b#c', 'd']]);
  });

  it('ends the word before &> and refuses an ambiguous descriptor', () => {
    expect(texts('a b&>c d'), 'word before &>').toEqual([['a', 'b', 'd']]);
    expect(() => parseShell('a 2&>c'), 'ambiguous descriptor').toThrow();
  });

  it('drops a file descriptor number or name before a redirection and no other word', () => {
    expect(texts('{fd}>x a {b >x {c}d>x'), 'named descriptor').toEqual([['a', '{b', '{c}d']]);
    expect(texts('a "2">x'), 'quoted number').toEqual([['a', '2']]);
    expect(texts('a 2"3">x'), 'number with a quoted part').toEqual([['a', '23']]);
    expect(texts("a $'2'>x"), 'ANSI-C number').toEqual([['a', '2']]);
    expect(parseShell('a $(b)2>x').at(-1)?.words.length, 'number that ends a dynamic word').toBe(2);
  });

  it('reads every redirection operator with its target', () => {
    expect(texts('a >b >>c <d <>e >|f >&g <&h 2>&- &>i &>>j <<<k l'), 'operators').toEqual([['a', 'l']]);
  });

  it('counts a process substitution as a word that is not known', () => {
    expect(flags('a <(b) c'), 'flags of the last command').toEqual([false]);
    expect(parseShell('a <(b) c').at(-1)?.words.map((word) => word.dynamic), 'argument').toEqual([false, true, false]);
    expect(texts('> >(a) b').at(-1), 'target of a redirection').toEqual(['b']);
  });

  it('refuses case syntax inside substitutions', () => {
    expect(texts('echo $(echo case) e').at(-1)).toEqual(['echo', '$', 'e']);
    expect(() => parseShell('echo $(case a in a) b;; esac)')).toThrow(ShellParseError);
  });

  it('tells arithmetic from nested subshells', () => {
    expect(texts('((a = 1 << 2)); b'), 'arithmetic command').toEqual([['b']]);
    expect(texts('((a); b)'), 'nested subshells').toEqual([['a'], ['b']]);
    expect(texts('echo $((a << 2)) b'), 'arithmetic expansion').toEqual([['echo', '$', 'b']]);
    expect(texts('echo $((a); b) c'), 'substitution that starts with a subshell').toEqual([['a'], ['b'], ['echo', '$', 'c']]);
    expect(texts('echo $((1 + (2 * 3))) b'), 'parentheses in arithmetic').toEqual([['echo', '$', 'b']]);
    expect(() => parseShell(raw`echo $(( ')' ))`)).toThrow(ShellParseError);
  });

  it('refuses arithmetic that ends inside a parameter expansion or counts a parenthesis of one', () => {
    for (const source of ['echo $((1 + ${x#))} # )); b', 'echo $((1 + ${x#\\}))} # )); b', 'echo $(( ( ${x#)} )) # )); b', 'echo $(( (1 + ${x#(} ) ))) b', 'echo $(( ${a:-(${b}} ))) c']) {
      expect(() => parseShell(source), source).toThrow(ShellDisputeError);
    }
    expect(texts('echo $(( ${a:-$(b)} + ${c:-${d}} )) e'), 'parentheses in pairs').toEqual([['b'], ['echo', '$', 'e']]);
  });

  it('refuses bracket arithmetic in which an expansion holds a bracket without its pair', () => {
    for (const source of ['echo $[1 + ${x#]} # ]; b', 'echo $[1 + ${x#[} ] ]; b', 'echo $[1 + `echo [` # ]; b # ]', 'echo $[1 + $(a # [\n) # ]; b # ]', 'echo $(( 1 + `ls # (` ) )) # b', 'echo ${y:-$[ } # ]}; b']) {
      expect(() => parseShell(source), source).toThrow(ShellDisputeError);
    }
    expect(texts('echo $[ ${a:-$(b [ c ])} + ${#d[@]} ] "$[ $(b) + 1 ]" ${x:-$[a + 1]} e'), 'brackets in pairs').toEqual([['b', '[', 'c', ']'], ['b'], ['echo', '$', '$', '$', 'e']]);
    expect(texts('echo $[ $(b \\[) ] c'), 'an escaped bracket').toEqual([['b', '['], ['echo', '$', 'c']]);
  });

  it('refuses a quote in bracket arithmetic and an escaped quote in backticks in arithmetic', () => {
    for (const source of ['echo "$[1 + " # ]"; b', 'echo $[ `b \\"c d\\"` ]', 'echo "$(( ${x:-`b \\"c d\\"`} ))"']) expect(() => parseShell(source), source).toThrow(ShellParseError);
    expect(texts('echo $[ $(b c\\"d) ]')[0], 'an escaped quote in another substitution').toEqual(['b', 'c"d']);
  });

  it('refuses a parameter expansion with a brace without its pair when a comment or a here-document can hold the end that zsh finds', () => {
    for (const source of ['a ${x%%{*} # }; b', 'a ${x:-${y#{}} # }; b', 'a ${x:-{{}} # }; b', 'a ${x%%{*} {} # }; b', 'a "$(a ${x#{} # }; b\n)"', 'cat <<E ${x%%{*}\n}; b\nE']) {
      expect(() => parseShell(source), source).toThrow(ShellDisputeError);
    }
    expect(texts('a ${x:-{}} # }'), 'the end stands behind it').toEqual([['a', '$}']]);
    expect(texts('a "${x%%{*}" ${x#\\{} ${x#\'{\'} # }'), 'a quoted brace').toEqual([['a', '$', '$', '$']]);
    expect(texts('a ${x%%{*} } b'), 'no comment').toEqual([['a', '$', '}', 'b']]);
    expect(texts('a ${x%%{*} # b'), 'no end').toEqual([['a', '$']]);
    expect(texts('} # a\nb ${x%%{*}'), 'an end in front of it').toEqual([['}'], ['b', '$']]);
  });

  it('reads an escaped quote in backticks as a quote only inside double quotes', () => {
    expect(texts('a "`b \\"c d\\"`"')[0], 'inside double quotes').toEqual(['b', 'c d']);
    expect(texts('a "${x:-`b \\"c d\\"`}"')[0], 'inside a quoted parameter expansion').toEqual(['b', 'c d']);
    expect(texts('a `b \\"c d\\"`')[0], 'outside double quotes').toEqual(['b', '"c', 'd"']);
    expect(texts('a `b \\`c\\` \\$d`').slice(0, 2), 'nested backticks').toEqual([['c'], ['b', '$', '$d']]);
  });

  it('marks the place of an unknown value with a dollar sign', () => {
    expect(texts('a x${b}y "x`c`y" x$(d)y x$((1))y x$[1]y').at(-1), 'marked words').toEqual(['a', 'x$y', 'x$y', 'x$y', 'x$y', 'x$y']);
  });

  it('marks each kind of expansion as dynamic and quoted text as known', () => {
    expect(flags('a `b` $c').length, 'the substituted command comes first').toBe(1);
    expect(parseShell('a "`b`" `b` $_ $- $! $# $$ $* x* x? [x] {1..3}').at(-1)?.words.slice(1).every((word) => word.dynamic), 'dynamic words').toBe(true);
    expect(flags(raw`a '$b' \$b "\$b" '*' "?" \* {} { } {b} "{a,b}" $"b" $'*' b$`).some(Boolean), 'known words').toBe(false);
  });

  it('reads parameter expansion endings, including the zsh single quote reading', () => {
    expect(texts('a ${b:-{}c}'), 'the first closing brace ends it').toEqual([['a', '$c}']]);
    expect(texts('a ${b:-${c}} d'), 'nested expansion').toEqual([['a', '$', 'd']]);
    expect(texts(raw`a ${'$'}{b:-\}} c`), 'escaped brace').toEqual([['a', '$', 'c']]);
    expect(texts('a ${b:-"}"} c'), 'brace in double quotes').toEqual([['a', '$', 'c']]);
    expect(texts(raw`a ${'$'}{b:-$'\'}'} c`), 'brace in an ANSI-C string').toEqual([['a', '$', 'c']]);
    expect(texts(`a "\${b:-'}" c`), 'zsh single quote inside double quotes').toEqual([['a', '$', 'c']]);
  });

  it('joins continued lines of an unquoted heredoc before it looks for the delimiter', () => {
    expect(texts('a <<E\nx\\\nE\nb\nE\nc'), 'delimiter after a continuation is text').toEqual([['a'], ['c']]);
    expect(texts('a <<EE\nE\\\nE\nb'), 'delimiter over two lines').toEqual([['a'], ['b']]);
    expect(texts('a <<E\nx\\\\\nE\nb'), 'escaped backslash joins nothing').toEqual([['a'], ['b']]);
    expect(texts("a <<'E'\nx\\\nE\nb"), 'quoted heredoc joins nothing').toEqual([['a'], ['b']]);
  });

  it('strips tabs only for <<- and reads the text of escapes in a heredoc body', () => {
    expect(texts('a <<E\n\tE\nb\nE\nc'), 'indented delimiter of <<').toEqual([['a'], ['c']]);
    expect(texts(raw`a <<E${'\n'}\$(b) \`c\`${'\n'}E`), 'escaped substitutions').toEqual([['a']]);
    expect(texts("a << 'E' b\n$(c)\nE"), 'quoted delimiter after a space').toEqual([['a', 'b']]);
  });

  it('refuses commands nested deeper than it reads, in every kind of nesting', () => {
    const kinds: [string, string][] = [['$(', ')'], ['<(', ')'], ['${x:-$(', ')}'], ['${x:-"', '"}'], ['$(( $(', ') ))']];
    for (const [open, close] of kinds) {
      expect(() => parseShell(`a ${open.repeat(3)}b${close.repeat(3)}`), `three levels of ${open}`).not.toThrow();
      expect(() => parseShell(`a ${open.repeat(20)}b${close.repeat(20)}`), `twenty levels of ${open}`).toThrow(/nested too deeply/);
    }
  });

  it('refuses each form it cannot finish, with its own message', () => {
    const forms: [string, RegExp][] = [
      ["a 'b", /single quote/],
      ['a "b', /double quote/],
      ['a "b\\', /double quote/],
      ['a $(b', /command substitution/],
      ['a <(b', /command substitution/],
      ['a `b', /backtick/],
      ['a "`b"', /backtick/],
      ["a $'b", /\$-quoted string/],
      ['a ${b', /parameter expansion/],
      ["a ${b:-'}", /unterminated quote/],
      ['a $((1', /unbalanced/],
      ['a $((1 + "2', /quote in arithmetic/],
      ['a $[1', /unbalanced/],
      ["a <<'E", /heredoc delimiter/],
      ["a <<$'E'\nE", /heredoc delimiter/],
      ['a <<"E\\"F"\nE', /heredoc delimiter/],
      ['a <<E\n`b\nE', /backtick/],
      ['a ${ b; }', /cannot read/],
      ['a "${|b; }"', /cannot read/],
      ['a ${c:-${\tb; }}', /cannot read/],
      ['a <<E\n${\nb; }\nE', /cannot read/],
    ];
    for (const [source, message] of forms) expect(() => parseShell(source), source).toThrow(message);
  });
});


describe('ambiguous parameter quotes and command boundaries', () => {
  it.each([
    `f() { echo "\${x//'"'/}"; mark here; echo "\${y//'"'/}"; }; echo "}"`,
    `echo "\${x//'"'/}"`, `echo "\${x#'"'}"`, `echo "\${x%'"'}"`,
  ])('asks when bash and zsh disagree on parameter quotes: %s', (source) => {
    expect(() => parseShell(source)).toThrow(ShellParseError);
  });
  it('resets the redirection operand at a command boundary', () => {
    expect(texts('ls foo<1-3>; mark here')).toContainEqual(['mark', 'here']);
  });
});
