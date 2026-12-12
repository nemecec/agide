// Run from app with explicit source folders.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const KiB = 1024;
const HEAD = 256 * KiB;
const TAIL = 512 * KiB;
const MAX_TAIL = 4 * 1024 * KiB;
const LINE = 1024 * KiB;
const FLAGS = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const uid = process.getuid();
const initialDirectory = process.cwd();
const measurements = resolve(import.meta.dirname, '../../docs/measurements');
const PARENT_DEPTH = 3;
const PARENT_ENTRIES = 20_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const transcriptName = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i;
const titleTypes = ['custom-title', 'ai-title', 'summary'];
const recordTypes = new Set([...titleTypes, 'last-prompt', 'agent-name', 'pr-link', 'attachment', 'user', 'assistant',
  'system', 'progress', 'file-history-snapshot', 'queue-operation']);
const recordKeys = new Set(['type', 'message', 'sessionId', 'cwd', 'gitBranch', 'entrypoint', 'version', 'timestamp',
  'customTitle', 'aiTitle', 'summary', 'lastPrompt', 'agentName', 'prNumber', 'prUrl', 'prRepository', 'attachment',
  'uuid', 'parentUuid', 'leafUuid', 'isSidechain', 'userType', 'requestId', 'isMeta', 'toolUseResult', 'subtype']);
const messageKeys = new Set(['id', 'type', 'role', 'content', 'model', 'stop_reason', 'stop_sequence', 'usage']);
const usageKeys = new Set(['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
  'service_tier', 'cache_creation']);
const cacheCreationKeys = new Set(['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']);
const blockKeys = new Map([
  ['text', new Set(['type', 'text', 'citations'])],
  ['tool_use', new Set(['type', 'id', 'name', 'input'])],
  ['tool_result', new Set(['type', 'tool_use_id', 'content', 'is_error'])],
  ['thinking', new Set(['type', 'thinking', 'signature'])],
  ['redacted_thinking', new Set(['type', 'data'])],
  ['image', new Set(['type', 'source'])],
]);
const typeKey = new Set(['type']);
const reviewWord = /^[a-z][a-z0-9]{0,31}([_-][a-z0-9]{1,16}){0,3}$/;
const accountNames = ['.claude.json', '.credentials.json', 'config.json'];
const usage = 'Usage: node scripts/import-shapes.mjs --claude-folder <path>... --parent <path>... --desktop <path>... [--entry-budget <entries>] [--out <file>] [--show-unfamiliar]';

function absolute(path) {
  // Keep the original components. A link before ".." must also be checked.
  return isAbsolute(path) ? path : initialDirectory + sep + path;
}

function argumentsOf(args) {
  const places = [];
  let output;
  let showUnfamiliar = false;
  let entryBudget = PARENT_ENTRIES;
  let index = 0;
  while (index < args.length) {
    const option = args[index++];
    if (option === '--show-unfamiliar') {
      showUnfamiliar = true;
      continue;
    }
    const start = index;
    while (index < args.length && !args[index].startsWith('--') && args[index]) index++;
    const values = args.slice(start, index);
    if (!values.length) throw Error();
    if (option === '--out' && values.length === 1 && !output) output = absolute(values[0]);
    else if (option === '--entry-budget' && values.length === 1 && /^[1-9]\d*$/.test(values[0])) {
      entryBudget = Number(values[0]);
      if (entryBudget > PARENT_ENTRIES) throw Error();
    } else if (['--claude-folder', '--parent', '--desktop'].includes(option)) {
      for (const path of values) places.push({ kind: option.slice(2), supplied: absolute(path) });
    } else throw Error();
  }
  if (!places.length) throw Error();
  return { places, entryBudget, showUnfamiliar, output: output ?? join(measurements, 'import-shapes.md') };
}

function add(map, key, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

const counts = new Map();
const count = name => add(counts, name);
function inspect(name) {
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    count('Links skipped');
    return;
  }
  return stat;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function enterDirectory(name, stat) {
  if (!stat?.isDirectory()) return false;
  process.chdir(name);
  return sameFile(stat, fs.lstatSync('.'));
}

const inputDirectories = new Map();

function enter(path, checkedDirectories, source) {
  // Each lookup is relative to the directory already checked, including the final open.
  process.chdir(sep);
  let directory = sep;
  for (const part of path.split(sep)) {
    if (!part || part === '.') continue;
    directory = resolve(directory, part);
    const expected = inputDirectories.get(directory);
    try {
      const stat = inspect(part);
      if (expected && (!stat || !sameFile(expected, stat))) throw Error();
      checkedDirectories?.push([directory, stat]);
      if (enterDirectory(part, stat)) continue;
    } catch (error) {
      if (!source || !directoryErrors.has(error.code)) throw error;
    }
    if (expected) throw Error();
    if (source) directoryFailure(directory, source);
    return false;
  }
  return true;
}

function ownedFile(stat) {
  return stat?.isFile() && stat.uid === uid;
}

const vanishedDirectories = 'Vanished directories';
const failedDirectories = new Map();
const directoryErrors = new Set(['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ELOOP']);

function directoryFailure(path, source) {
  if (!failedDirectories.has(path)) {
    count(vanishedDirectories);
  }
  const mayHideTranscripts = source.kind !== 'desktop' || failedDirectories.get(path) === true;
  failedDirectories.set(path, mayHideTranscripts);
  source.directoryFailure = true;
}

function* readEntries(dir, budget) {
  while (!budget || budget.left > 0) {
    const entry = dir.readSync();
    if (!entry) return;
    if (budget && --budget.left === 0) count('Parent entry limits reached');
    yield entry;
  }
}

function* entries(path, budget, source, directory) {
  if (budget?.left === 0) return;
  let dir;
  try {
    if (!enter(directory ? dirname(path) : path, undefined, source)) return;
    if (directory && !enterDirectory(basename(path), directory)) {
      directoryFailure(path, source);
      return;
    }
    dir = fs.opendirSync('.', { bufferSize: budget ? 1 : 32 });
    yield* readEntries(dir, budget);
  } catch (error) {
    if (!directoryErrors.has(error.code)) throw error;
    directoryFailure(path, source);
  } finally {
    dir?.closeSync();
  }
}

const sources = [];
const sourcePaths = new Map();
const partialParents = new Set();
const sourceIndices = new Map();
const transcripts = [];
const inputFiles = new Set();
const sessions = new Map();
const unreadableIds = new Set();
const desktops = [];
const sizes = new Map();
let discoveryBytes = 0;
let windowBytes = 0;
let censusBytes = 0;

function sizeOf(kind, size) {
  if (!sizes.has(kind)) sizes.set(kind, []);
  sizes.get(kind).push(size);
}

function source(kind) {
  add(sourceIndices, kind);
  const item = { label: kind + ' #' + sourceIndices.get(kind), files: 0 };
  sources.push(item);
  return item;
}

const accountSizes = new Map();
const defaultAccountParents = new Set();
function sizeBucket(bytes) {
  if (bytes === 0) return 'under 1 B';
  function format(n) {
    for (const [unit, scale] of [['GiB', KiB ** 3], ['MiB', KiB ** 2], ['KiB', KiB]]) {
      if (n >= scale) return (n / scale) + ' ' + unit;
    }
    return n + ' B';
  }
  const lower = 2 ** Math.floor(Math.log2(bytes));
  return format(lower) + ' to ' + format(lower * 2);
}

function accountSize(dir, name, state) {
  if (!enter(dir, undefined, state)) return;
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) count('Links skipped');
  if (!accountSizes.has(name)) accountSizes.set(name, new Map());
  const bucket = ownedFile(stat) && stat.nlink === 1 ? sizeBucket(stat.size) : 'n/a';
  add(accountSizes.get(name), bucket);
}

const hardLinks = 'Hard-linked input files skipped';
const vanished = 'Vanished or unreadable files';
const incomplete = () => [vanished, vanishedDirectories, hardLinks, 'Parent entry limits reached'].some(label => counts.has(label));

function fileAt(dir, entry, visited, id) {
  const name = entry.name;
  if (visited) {
    const path = join(dir, name);
    if (visited.has(path)) return;
    visited.add(path);
  }
  let stat;
  try {
    if (enter(dir)) stat = inspect(name);
  } catch (error) {
    if (!error.code) throw error;
  }
  if (!stat && entry.isFile()) count(vanished);
  if (!ownedFile(stat) || stat.nlink !== 1) {
    if (stat?.isFile() && stat.nlink !== 1) count(hardLinks);
    if (id) unreadableIds.add(id);
    return;
  }
  const identity = stat.dev + ':' + stat.ino;
  if (inputFiles.has(identity)) return;
  inputFiles.add(identity);
  return { dir, name, stat, id };
}

function readFile(file, consume) {
  if (file.skipped) return;
  function skip(reason) {
    count(reason);
    file.skipped = true;
  }
  try {
    if (!enter(file.dir)) return skip(vanished);
    const before = inspect(file.name);
    if (!ownedFile(before) || !sameFile(before, file.stat)) return skip(vanished);
    if (before.nlink !== 1) return skip(hardLinks);
    const fd = fs.openSync(file.name, fs.constants.O_RDONLY | FLAGS);
    try {
      const actual = fs.fstatSync(fd);
      if (actual.nlink !== 1) return skip(hardLinks);
      const unchanged = actual.size === file.stat.size && actual.mtimeMs === file.stat.mtimeMs;
      const appended = transcriptName.test(file.name) && actual.size > file.stat.size;
      if (!ownedFile(actual) || !sameFile(actual, before) || (!unchanged && !appended)) return skip(vanished);
      return consume(fd, file.stat.size);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'ESTALE', 'EIO'].includes(error.code)) throw error;
    skip(vanished);
  }
}

function readBytes(fd, start, length, onRead) {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buffer, done, length - done, start + done);
    if (!n) throw Object.assign(Error(), { code: 'ESTALE' });
    onRead(n);
    done += n;
  }
  return buffer;
}

function discoverClaude(dir, budget, state, projectsEntries) {
  const projects = join(dir, 'projects');
  for (const project of projectsEntries) {
    if (!isDirectory(project)) continue;
    const folder = join(projects, project.name);
    for (const entry of entries(folder, budget, state)) {
      const match = transcriptName.exec(entry.name);
      if (!match) {
        if (entry.isSymbolicLink()) count('Links skipped');
        continue;
      }
      const id = match[1].toLowerCase();
      const file = fileAt(folder, entry, state.visited, id);
      if (!file) continue;
      state.files++;
      file.source = state;
      transcripts.push(file);
      sizeOf('Transcript', file.stat.size);
    }
  }
  if (!state.origin && (state.files || !budget)) {
    state.origin = source('claude-folder');
    accountSize(dir, '.claude.json', state);
    accountSize(dir, '.credentials.json', state);
  }
}

function isDirectory(entry) {
  if (entry.isSymbolicLink()) count('Links skipped');
  return entry.isDirectory();
}

function discoverDesktop(dir, budget, state, accounts) {
  if (!state.origin) {
    state.origin = source('desktop');
    accountSize(dir, 'config.json', state);
  }
  const origin = state.origin;
  const base = join(dir, 'claude-code-sessions');
  for (const account of accounts) {
    if (!isDirectory(account)) continue;
    const accountDir = join(base, account.name);
    for (const org of entries(accountDir, budget, state)) {
      if (!isDirectory(org)) continue;
      const folder = join(accountDir, org.name);
      for (const entry of entries(folder, budget, state)) {
        if (!/^local_.*\.json$/.test(entry.name)) {
          if (entry.isSymbolicLink()) count('Links skipped');
          continue;
        }
        const file = fileAt(folder, entry, state.visited);
        if (!file) continue;
        state.files++;
        sizeOf('Desktop metadata', file.stat.size);
        if (file.stat.size > LINE) {
          count('Oversized desktop files');
          continue;
        }
        const buffer = readFile(file, (fd, size) => readBytes(fd, 0, size, n => { discoveryBytes += n; }));
        if (!buffer) continue;
        const record = parseObject(buffer);
        if (!record) {
          count('Invalid desktop files');
          continue;
        }
        desktops.push({ origin, source: state, current: record.cliSessionId, prior: Array.isArray(record.priorCliSessionIds) ? record.priorCliSessionIds : [],
          archived: record.isArchived === true });
      }
    }
  }
}

function sourceState(kind, dir, budget, parent) {
  const identity = kind + ':' + dir;
  let state = sourcePaths.get(identity);
  if (!state) {
    state = { kind, dir, parents: new Set(), files: 0, visited: budget ? new Set() : undefined };
    sourcePaths.set(identity, state);
  }
  if (parent) state.parents.add(parent);
  return state;
}

function discover(state, budget, directory, supplied) {
  const { kind, dir } = state;
  if (!state.complete) {
    const base = kind === 'desktop' ? 'claude-code-sessions' : 'projects';
    const children = directory?.isDirectory() ? entries(join(dir, base), budget, state, directory) : [];
    if (kind === 'desktop') discoverDesktop(dir, budget, state, children);
    else discoverClaude(dir, budget, state, children);
    if (state.origin) state.origin.files = state.files;
    state.complete = budget?.left !== 0;
    if (state.complete) state.visited = undefined;
  }
  const folder = supplied ? resolve(supplied) : dir;
  if (state.origin && kind === 'claude-folder' && basename(folder) === '.claude') {
    let parent = dirname(folder);
    if (supplied) {
      try {
        parent = fs.realpathSync.native(parent);
      } catch (error) {
        if (!directoryErrors.has(error.code)) throw error;
        directoryFailure(parent, state);
        return state.files;
      }
    }
    if (!defaultAccountParents.has(parent)) {
      accountSize(parent, '.claude.json', state);
      defaultAccountParents.add(parent);
    }
  }
  return state.files;
}

function accountDirectories(child, parent) {
  if (!enter(child, undefined, parent)) return;
  try {
    return [inspect('projects'), inspect('claude-code-sessions')];
  } catch (error) {
    if (!directoryErrors.has(error.code)) throw error;
  }
  directoryFailure(child, parent);
}

function discoverParent(dir, depth, budget, parent, children) {
  let files = 0;
  for (const entry of children) {
    if (!isDirectory(entry)) continue;
    const child = join(dir, entry.name);
    if (failedDirectories.has(child)) {
      if (failedDirectories.get(child)) parent.directoryFailure = true;
      continue;
    }
    const directories = accountDirectories(child, parent);
    if (!directories) continue;
    const [claude, desktop] = directories;
    let found = 0;
    if (claude?.isDirectory()) found += discover(sourceState('claude-folder', child, budget, parent), budget, claude);
    if (desktop?.isDirectory()) found += discover(sourceState('desktop', child, budget, parent), budget, desktop);
    files += found;
    if (!found && depth < PARENT_DEPTH) files += discoverParent(child, depth + 1, budget, parent, entries(child, budget, parent));
  }
  return files;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseObject(buffer) {
  try {
    const record = JSON.parse(decoder.decode(buffer));
    if (object(record)) return record;
  } catch {
    // Malformed input contributes only to a count.
  }
}

// Deliver complete lines with their starting byte offset. Drop oversized lines through their newline.
function scanLines(buffers, offset, startsOnLine, endsAtEof, onLine) {
  let parts = [];
  let length = 0;
  let skip = !startsOnLine;
  let lineStart = offset;
  function finish() {
    if (!skip) onLine(length > LINE ? undefined : Buffer.concat(parts, length), lineStart);
    parts = [];
    length = 0;
    skip = false;
  }
  for (const buffer of buffers) {
    let pos = 0;
    while (pos < buffer.length) {
      const newline = buffer.indexOf(10, pos);
      const end = newline < 0 ? buffer.length : newline;
      if (!skip) {
        length += end - pos;
        if (length <= LINE) parts.push(buffer.subarray(pos, end));
        else parts = [];
      }
      if (newline < 0) break;
      finish();
      pos = newline + 1;
      lineStart = offset + pos;
    }
    offset += buffer.length;
  }
  if (endsAtEof && length) finish();
}

function scanWindow(fd, size) {
  function read(start, length) {
    return readBytes(fd, start, length, n => { windowBytes += n; });
  }
  const head = read(0, Math.min(size, HEAD));
  scanLines([head], 0, true, head.length === size, line => { if (line) parseObject(line); });
  let suffix = Buffer.alloc(0);
  let end = size;
  for (let limit = TAIL; ; limit *= 2) {
    const start = Math.max(0, size - limit);
    const readStart = Math.max(0, start - 1);
    const cachedEnd = Math.min(head.length, end);
    const prefix = head.subarray(readStart, cachedEnd);
    const freshStart = Math.max(readStart, cachedEnd);
    suffix = Buffer.concat([prefix, read(freshStart, end - freshStart), suffix]);
    const aligned = start === 0 || suffix[0] === 10;
    let found = false;
    scanLines([suffix.subarray(start - readStart)], start, aligned, true, line => {
      if (line && titleTypes.includes(parseObject(line)?.type)) found = true;
    });
    if (found) return limit;
    if (start === 0 || limit === MAX_TAIL) return;
    end = readStart;
  }
}

const types = new Map();
const keys = new Map();
const blocks = new Map();
const unfamiliar = new Map();
const positions = new Map([...titleTypes, 'pr-link'].map(type => [type, [0, 0, 0]]));

function reviewable(name) {
  if (typeof name !== 'string' || name.length > 64 || !reviewWord.test(name)) return false;
  if (/[a-f0-9]{8}|[0-9]{6}/.test(name)) return false;
  // Long opaque tokens and mixed letter/digit strings can encode identifiers.
  return name.split(/[_-]/).every(word => /^[a-z]{1,16}$/.test(word) && /[aeiouy]/.test(word));
}

function collectNames(record, file) {
  const names = new Set();
  function other(name, placeholder, eligible) {
    if (options.showUnfamiliar && eligible && reviewable(name)) names.add(name);
    return placeholder;
  }
  const known = recordTypes.has(record.type);
  const type = known ? record.type : other(record.type, '<other type>', true);
  add(types, type);
  if (!keys.has(type)) keys.set(type, new Map());
  const byKey = keys.get(type);
  const pending = [[record, known ? recordKeys : typeKey]];
  while (pending.length) {
    const [value, fields] = pending.pop();
    if (Array.isArray(value)) {
      for (const item of value) {
        if (fields === blockKeys && object(item)) {
          const schema = blockKeys.get(item.type);
          add(blocks, schema ? item.type : other(item.type, '<other type>', true));
          pending.push([item, schema ?? typeKey]);
        } else if (item && typeof item === 'object') pending.push([item, undefined]);
      }
      continue;
    }
    for (const [key, child] of Object.entries(value)) {
      const fixed = fields?.has(key);
      const review = fields && fields !== typeKey && fields !== blockKeys.get('tool_result');
      add(byKey, fixed ? key : other(key, '<other key>', review));
      if (!child || typeof child !== 'object') continue;
      let next;
      if (fields === recordKeys && key === 'message' && object(child) && ['user', 'assistant'].includes(type)) next = messageKeys;
      if (fields === messageKeys && key === 'content' && Array.isArray(child)) next = blockKeys;
      if (fields === messageKeys && key === 'usage' && object(child)) next = usageKeys;
      if (fields === usageKeys && key === 'cache_creation' && object(child)) next = cacheCreationKeys;
      pending.push([child, next]);
    }
  }
  for (const name of names) {
    const seen = unfamiliar.get(name);
    if (seen) {
      seen.records++;
      if (seen.first !== file) seen.multiple = true;
    } else if (unfamiliar.size < 20_000) {
      unfamiliar.set(name, { first: file, records: 1, multiple: false });
    }
  }
  return type;
}

function creationCalls(record, facts) {
  if (record.type !== 'assistant' || !Array.isArray(record.message?.content)) return;
  for (const block of record.message.content) {
    if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
    if (/(?:^|__)(?:create[_-]pull[_-]request|createPullRequest)$/i.test(block.name)) facts.tool = true;
    if (block.name !== 'Bash' || typeof block.input?.command !== 'string') continue;
    if (callsGhCreate(block.input.command)) facts.gh = true;
  }
}

function hereDelimiter(command, start) {
  let i = start + 2;
  const stripTabs = command[i] === '-';
  if (stripTabs) i++;
  while (command[i] === ' ' || command[i] === '\t') i++;
  const wordStart = i;
  let word = '';
  let quote = '';
  for (; i < command.length; i++) {
    const ch = command[i];
    if (!quote && /[\s;&|<>()]/.test(ch)) break;
    if (ch === '\\' && quote !== "'" && (!quote || /[$`"\\\n]/.test(command[i + 1]))) {
      if (++i === command.length) return;
      if (command[i] !== '\n') word += command[i];
    } else if (quote && ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else word += ch;
  }
  if (!quote && i > wordStart) return { word, stripTabs, end: i };
}

function endOfHereDocuments(command, newline, documents) {
  for (const { word, stripTabs } of documents) {
    for (;;) {
      if (newline >= command.length) return command.length;
      const start = newline + 1;
      const end = command.indexOf('\n', start);
      newline = end < 0 ? command.length : end;
      const line = command.slice(start, newline);
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === word) break;
    }
  }
  return newline;
}

const commandPrefixes = new Set(['if', 'while', 'until', 'then', 'elif', 'else', 'do', '{', '!']);

function shellContext(end) {
  return { end, groups: 0, quote: '', documents: [], position: 'start', operand: false,
    word: null, quoted: false, assignment: undefined };
}

function finishWord(shell) {
  const { word, quoted, assignment } = shell;
  if (word === null) return false;
  shell.word = null;
  shell.quoted = false;
  shell.assignment = undefined;
  if (shell.operand) {
    shell.operand = false;
    return false;
  }
  if (shell.position === 'start') {
    if (assignment || (!quoted && commandPrefixes.has(word))) return false;
    if (word === 'command' || word === 'exec') {
      shell.position = 'name';
      return false;
    }
  }
  return commandWord(shell, word);
}

function commandWord(shell, word) {
  switch (shell.position) {
    case 'start':
    case 'name': {
      const name = basename(word);
      shell.position = name === 'env' ? 'env options' : name === 'gh' ? 'pr' : 'argument';
      break;
    }
    case 'env unset':
      shell.position = 'env options';
      break;
    case 'env split':
      shell.position = 'env options';
      // Only plain words in the split string have a measured interpretation.
      if (/^[A-Za-z0-9_./=+ \t-]+$/.test(word)) {
        return word.trim().split(/[ \t]+/).some(part => commandWord(shell, part));
      }
      shell.position = 'argument';
      break;
    case 'env options':
      if (word === '-i') break;
      if (word === '-u' || word === '-S') {
        shell.position = word === '-u' ? 'env unset' : 'env split';
        break;
      }
      // env options end at the first assignment or command.
    case 'env assignments':
      if (/^[A-Za-z_]\w*=/.test(word)) shell.position = 'env assignments';
      else shell.position = basename(word) === 'gh' ? 'pr' : 'argument';
      break;
    case 'repo before pr':
      shell.position = 'pr';
      break;
    case 'repo before create':
      shell.position = 'create';
      break;
    case 'pr':
    case 'create':
      if (word === '-R' || word === '--repo') {
        shell.position = shell.position === 'pr' ? 'repo before pr' : 'repo before create';
        break;
      }
      if (word.startsWith('--repo=') || /^-R[^=]/.test(word)) break;
      if (shell.position === 'create') {
        shell.position = 'argument';
        return word === 'create';
      }
      shell.position = word === 'pr' ? 'create' : 'argument';
      break;
  }
  return false;
}

function callsGhCreate(command) {
  let shell = shellContext('');
  const outer = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (ch === '\\' && shell.quote !== "'" && (!shell.quote || '$`"\\\n'.includes(next))) {
      i++;
      if (next !== '\n') {
        shell.word = (shell.word ?? '') + (next ?? '\\');
        shell.quoted = true;
      }
    } else if (shell.quote && ch === shell.quote) {
      shell.quote = '';
    } else if (ch === '`' && shell.end === '`') {
      if (finishWord(shell)) return true;
      shell = outer.pop();
    } else if (shell.quote !== "'" && (command.startsWith('$(', i) || ch === '`')) {
      // A substitution occupies part of the outer word even when it contains a command separator.
      shell.word = (shell.word ?? '') + '\0';
      shell.quoted = true;
      outer.push(shell);
      if (ch === '$') i++;
      shell = shellContext(ch === '$' ? ')' : '`');
    } else if (shell.quote) {
      shell.word += ch;
    } else if (ch === "'" || ch === '"') {
      shell.word ??= '';
      shell.quoted = true;
      shell.quote = ch;
    } else if (ch === '#' && shell.word === null) {
      const newline = command.indexOf('\n', i);
      if (newline < 0) break;
      i = newline - 1;
    } else if (' \t\n;&|()<>'.includes(ch)) {
      if (finishWord(shell)) return true;
      if (ch === ' ' || ch === '\t') continue;
      if (command.startsWith('<<<', i)) {
        shell.operand = true;
        i += 2;
      } else if (command.startsWith('<<', i)) {
        const delimiter = hereDelimiter(command, i);
        if (!delimiter) return false;
        shell.documents.push(delimiter);
        i = delimiter.end - 1;
      } else if (ch === '<' || ch === '>') {
        shell.operand = true;
        if (next === ch || next === '&') i++;
      } else if (ch === ')' && shell.groups === 0 && shell.end === ')') {
        shell = outer.pop();
      } else {
        if (ch === '(') shell.groups++;
        if (ch === ')' && shell.groups) shell.groups--;
        if (ch === '\n' && shell.documents.length) {
          i = endOfHereDocuments(command, i, shell.documents);
          shell.documents.length = 0;
        }
        shell.position = ch === ')' ? 'argument' : 'start';
        shell.operand = false;
      }
    } else {
      if (ch === '=' && shell.assignment === undefined) {
        shell.assignment = !shell.quoted && /^[A-Za-z_]\w*$/.test(shell.word ?? '');
      }
      shell.word = (shell.word ?? '') + ch;
    }
  }
  return !shell.quote && finishWord(shell);
}

function census(fd, size, file) {
  const facts = file.facts;
  function* chunks() {
    for (let start = 0; start < size; start += 64 * KiB) {
      yield readBytes(fd, start, Math.min(64 * KiB, size - start), n => { censusBytes += n; });
    }
  }
  scanLines(chunks(), 0, true, true, (line, start) => {
    if (!line) {
      facts.invalid = true;
      return count('Oversized lines');
    }
    const record = parseObject(line);
    if (!record) {
      facts.invalid = true;
      return count('Invalid lines');
    }
    const type = collectNames(record, file);
    if (positions.has(type)) positions.get(type)[Math.floor(3 * start / size)]++;
    if (titleTypes.includes(type)) facts.titles.add(type);
    if (type === 'user') facts.user = true;
    if (type === 'pr-link') facts.pr = true;
    creationCalls(record, facts);
  });
}

function desktopRows() {
  const details = [];
  const groups = new Map(['All desktop sessions', 'Archived', 'Empty', 'Unknown'].map(label => [label, [0, 0, 0, 0]]));
  const indices = new Map();
  const userIds = new Set();
  const verifiedIds = new Set();
  const uncertainIds = new Set(unreadableIds);
  const idsInFailedSources = new Set();
  for (const file of transcripts) {
    if (file.source.directoryFailure) idsInFailedSources.add(file.id);
    if (file.facts.user) userIds.add(file.id);
    if (!file.skipped && !file.facts.invalid) verifiedIds.add(file.id);
    if (file.skipped || file.facts.invalid || file.source.partialParent) uncertainIds.add(file.id);
  }
  function size(id) {
    return typeof id === 'string' ? sessions.get(id.toLowerCase())?.stat.size : undefined;
  }
  for (const { origin, source, current, prior, archived } of desktops) {
    add(indices, origin);
    const session = indices.get(origin);
    const bytes = size(current);
    const column = bytes === undefined ? 3 : bytes === 0 ? 2 : 1;
    const evidence = [current, ...prior].filter(id => typeof id === 'string').map(id => id.toLowerCase());
    const hasUser = evidence.some(id => userIds.has(id));
    const missingFromFailedSource = evidence.some(id => !verifiedIds.has(id)) &&
      ([...source.parents].some(parent => parent.directoryFailure) ||
       sourcePaths.get('claude-folder:' + source.dir)?.directoryFailure || evidence.some(id => idsInFailedSources.has(id)));
    const unknown = !hasUser && (source.partialParent || evidence.some(id => uncertainIds.has(id)) ||
      missingFromFailedSource || !evidence.some(id => verifiedIds.has(id)));
    const empty = !hasUser && !unknown;
    for (const [label, group] of groups) {
      if ((label === 'Archived' && !archived) || (label === 'Empty' && !empty) || (label === 'Unknown' && !unknown)) continue;
      group[0]++;
      group[column]++;
    }
    function row(role, n) {
      details.push([origin.label, session, role, n === undefined ? 'missing' : 'present', n ?? '—']);
    }
    row('current', bytes);
    prior.forEach((id, i) => row('prior ' + (i + 1), size(id)));
  }
  return { details, groups: [...groups].map(([label, group]) => [label, ...group]) };
}

function table(title, columns, rows) {
  return ['## ' + title, '', columns, columns.map(() => '---'), ...rows]
    .map(row => typeof row === 'string' ? row : '| ' + row.join(' | ') + ' |').join('\n') + '\n';
}

// A completed census takes precedence. A completed window scan contributes its measured hit.
function scanRank(file) {
  return file.skipped ? Number(file.windowScanned) : 2;
}

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | FLAGS;

function openRootListing(place) {
  if (!enter(place.path)) throw Error();
  // Node lists directories by path. Both opens use the same working directory, even if its name changes.
  const fd = fs.openSync('.', directoryFlags);
  try {
    if (!sameFile(place.identity, fs.fstatSync(fd))) throw Error();
    return fs.opendirSync('.', { bufferSize: place.kind === 'parent' ? 1 : 32 });
  } finally {
    fs.closeSync(fd);
  }
}

function discoverPlace(place, entryBudget, parents) {
  const { kind, path: dir } = place;
  const listing = openRootListing(place);
  try {
    if (kind === 'parent') {
      if (!parents.has(dir)) {
        parents.add(dir);
        const origin = source(kind);
        const budget = { left: entryBudget };
        origin.files = discoverParent(dir, 1, budget, origin, readEntries(listing, budget));
        if (!budget.left) partialParents.add(dir);
      }
    } else {
      const base = kind === 'desktop' ? 'claude-code-sessions' : 'projects';
      const state = sourceState(kind, dir);
      let directory;
      for (const entry of readEntries(listing)) {
        if (entry.name !== base || !isDirectory(entry)) continue;
        try {
          directory = inspect(base);
        } catch (error) {
          if (!directoryErrors.has(error.code)) throw error;
        }
        if (!directory?.isDirectory()) directoryFailure(join(dir, base), state);
      }
      discover(state, undefined, directory, place.supplied);
    }
  } finally {
    listing.closeSync();
  }
}

function measure(places, entryBudget) {
  const start = performance.now();
  const parents = new Set();
  for (const place of places) discoverPlace(place, entryBudget, parents);
  for (const state of sourcePaths.values()) {
    for (let dir = state.dir; ; dir = dirname(dir)) {
      if (partialParents.has(dir)) state.partialParent = true;
      if (state.partialParent || dir === dirname(dir)) break;
    }
  }
  const discovered = performance.now();
  for (const file of transcripts) {
    file.hit = readFile(file, scanWindow);
    file.windowScanned = !file.skipped;
  }
  const scanned = performance.now();
  for (const file of transcripts) {
    file.facts = { titles: new Set(), pr: false, gh: false, tool: false, user: false };
    readFile(file, (fd, size) => census(fd, size, file));
    const previous = sessions.get(file.id);
    if (!previous || scanRank(file) > scanRank(previous) || (scanRank(file) === scanRank(previous) && file.stat.size > previous.stat.size)) {
      sessions.set(file.id, file);
    }
  }
  const finished = performance.now();
  const combinations = new Map();
  const hits = new Map();
  let linked = 0, created = 0, gh = 0, tool = 0;
  let measured = 0;
  for (const { facts, hit, skipped, windowScanned } of sessions.values()) {
    if (windowScanned) measured++;
    if (hit) add(hits, hit);
    if (!skipped) add(combinations, titleTypes.filter(type => facts.titles.has(type)).join(', ') || 'none');
  }
  const signals = new Map();
  for (const file of transcripts) {
    if (file.skipped) continue;
    const id = file.id;
    const flags = signals.get(id) ?? { pr: false, gh: false, tool: false };
    flags.pr ||= file.facts.pr;
    flags.gh ||= file.facts.gh;
    flags.tool ||= file.facts.tool;
    signals.set(id, flags);
  }
  for (const facts of signals.values()) {
    if (!facts.pr) continue;
    linked++;
    if (facts.gh || facts.tool) created++;
    if (facts.gh) gh++;
    if (facts.tool) tool++;
  }
  const distributions = [];
  for (const [kind, values] of sizes) {
    values.sort((a, b) => a - b);
    const quantile = p => values[Math.ceil(values.length * p) - 1];
    distributions.push([kind, values.length, values[0], quantile(0.5), quantile(0.9), values.at(-1)]);
  }
  const desktop = desktopRows();
  const share = hits => measured ? (100 * hits / measured).toFixed(1) + '%' : '—';
  const code = name => '`' + name + '`';
  return [
    '# Import shapes\n\nMade ' + new Date().toISOString() + ' by `import-shapes.mjs`. ' +
      'Record types, block types and key names come only from the fixed list. Other names appear as counts under placeholders. ' +
      'The report omits input field values and transcript text. ' +
      'The report includes counts, sizes and scan timings. Exact transcript sizes and counts can single out one file. ' +
      'Protected file sizes use power-of-two ranges. ' +
      'Command detection follows shell words and approximates shell behavior without a full parser. ' +
      'The pull request creation counts are estimates.\n',
    ...(incomplete() ? ['Scan incomplete. See the skipped file, vanished directory and entry limit counts.\n'] : []),
    table('Sources', ['Folder', 'Transcript or metadata files'], sources.map(s => [s.label, s.files])),
    table('Discovery and reads', ['Pass', 'Milliseconds', 'File bytes read'], [
      ['Discovery', (discovered - start).toFixed(1), discoveryBytes], ['Head and tail', (scanned - discovered).toFixed(1), windowBytes],
      ['Full record census', (finished - scanned).toFixed(1), censusBytes],
    ]),
    table('Totals', ['Measure', 'Count'], [['Transcripts', transcripts.length], ['Unique sessions', sessions.size],
      ...['Links skipped', 'Invalid lines', 'Oversized lines', 'Invalid desktop files', 'Oversized desktop files', 'Parent entry limits reached', hardLinks, vanished, vanishedDirectories]
        .map(label => [label, counts.get(label) ?? 0])]),
    table('File sizes in bytes', ['Kind', 'Files', 'Minimum', 'Median (nearest rank)', '90th percentile', 'Maximum'], distributions),
    table('Account file size ranges', ['File', 'Size (upper bound excluded)', 'Files'], [...accountSizes].sort().flatMap(([name, buckets]) =>
      [...buckets].sort().map(([bucket, n]) => [name, bucket, n]))),
    table('Content block types', ['Block type', 'Blocks'], [...blocks].sort().map(([name, n]) => [code(name), n])),
    table('Record types across all transcripts', ['Record type', 'Records'], [...types].sort().map(([name, n]) => [code(name), n])),
    table('Keys across all transcripts', ['Record type', 'Key', 'Occurrences'], [...keys].sort().flatMap(([type, map]) =>
      [...map].sort().map(([key, n]) => [code(type), code(key), n]))),
    table('Record starts by byte third', ['Type', 'Head', 'Middle', 'Tail'], [...positions].map(([type, bins]) => [type, ...bins])),
    table('Title records in the largest successfully scanned copy of each session', ['Types present', 'Sessions'], [...combinations].sort()),
    table('First tail window with a complete title record', ['Window', 'Found', 'Sessions scanned', 'Share'],
      [[TAIL, '512 KiB'], [2 * TAIL, '1 MiB'], [4 * TAIL, '2 MiB'], [MAX_TAIL, '4 MiB']].map(([limit, label]) => {
        const found = hits.get(limit) ?? 0;
        return [label, found, measured, share(found)];
      })),
    table('Pull request links and creation calls', ['Pattern', 'Sessions'], [
      ['pr-link sessions', linked], ['pr-link plus creation', created], ['gh pr create', gh], ['Create pull request tool', tool],
    ]),
    'An empty desktop session has a verified transcript and no user record in its current or prior copies. ' +
      'Unknown means the available records and discovery coverage could not establish emptiness.\n',
    table('Desktop sessions by current transcript at discovery', ['Group', 'Sessions', 'Current transcript has bytes', 'Current transcript zero bytes', 'Current transcript missing'], desktop.groups),
    table('Desktop transcript matches at discovery', ['Folder', 'Session index', 'Entry', 'Transcript', 'Bytes'], desktop.details),
  ].join('\n');
}

function showUnfamiliar() {
  console.log('These names come from the input and must not be committed.');
  const candidates = [...unfamiliar].filter(([, seen]) => seen.records >= 5 && seen.multiple);
  for (const name of candidates.map(([name]) => name).sort()) console.log(name);
}

function checkOutput(path, checkedDirectories) {
  if (path.endsWith(sep)) throw Error();
  const below = relative(measurements, resolve(path));
  if (!below || below === '..' || below.startsWith('..' + sep) || isAbsolute(below)) throw Error();
  if (!enter(dirname(path), checkedDirectories) || accountNames.includes(basename(path).toLowerCase())) throw Error();
  return checkOutputName(basename(path));
}

function checkOutputName(name) {
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (stat && (!ownedFile(stat) || stat.nlink !== 1 || inputFiles.has(stat.dev + ':' + stat.ino))) throw Error();
  return stat;
}

function checkInputDirectories(places) {
  for (const [component, stat] of inputDirectories) {
    if (!sameFile(stat, fs.lstatSync(component))) throw Error();
  }
  for (const place of places) {
    if (!sameFile(place.identity, fs.statSync(place.supplied))) throw Error();
  }
}

const temporaryMayRemain = new Error('A temporary file may remain in the output folder.');

function writeReport(path, report, places) {
  const checkedDirectories = [];
  const before = checkOutput(path, checkedDirectories);
  if (before && ![...sessions.values()].some(file => !file.skipped) && !desktops.length) {
    if (!incomplete()) {
      console.error('No sessions found. The previous report is intact.');
      process.exitCode = 1;
    } else console.error('Scan incomplete. The previous report is intact.');
    return;
  }
  const name = basename(path);
  const temporary = '.import-shapes-' + randomUUID() + '.tmp';
  if (temporary === name) throw Error();
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | FLAGS;
  const fd = fs.openSync(temporary, flags, 0o600);
  let created;
  try {
    try {
      created = fs.fstatSync(fd);
      if (!ownedFile(created) || created.nlink !== 1) throw Error();
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, report);
    } finally {
      fs.closeSync(fd);
    }
    for (const [component, stat] of checkedDirectories) {
      if (!sameFile(stat, fs.lstatSync(component))) throw Error();
    }
    const current = checkOutputName(name);
    if (before ? !current || !sameFile(before, current) : current) throw Error();
    const staged = checkOutputName(temporary);
    if (!staged || !sameFile(created, staged)) throw Error();
    checkInputDirectories(places);
    fs.renameSync(temporary, name);
  } catch (error) {
    if (!created) throw temporaryMayRemain;
    try {
      const remaining = fs.lstatSync(temporary, { throwIfNoEntry: false });
      if (remaining) {
        if (!sameFile(created, remaining)) throw temporaryMayRemain;
        fs.unlinkSync(temporary);
      }
    } catch {
      throw temporaryMayRemain;
    }
    throw error;
  }
}

let options;
try {
  options = argumentsOf(process.argv.slice(2));
  for (const place of options.places) {
    const components = [];
    try {
      place.path = fs.realpathSync.native(place.supplied);
    } catch {
      throw Error(usage);
    }
    if (!enter(place.path, components)) throw Error(usage);
    place.path = process.cwd();
    // Keep the inode allocated until publication, including when its last name disappears.
    place.fd = fs.openSync('.', directoryFlags);
    place.identity = fs.fstatSync(place.fd);
    if (!sameFile(place.identity, fs.lstatSync('.'))) throw Error();
    for (const [path, stat] of components) inputDirectories.set(path, stat);
    inputDirectories.set(place.path, place.identity);
  }
  checkOutput(options.output);
  const report = measure(options.places, options.entryBudget);
  checkInputDirectories(options.places);
  writeReport(options.output, report, options.places);
  if (options.showUnfamiliar) showUnfamiliar();
} catch (error) {
  if (error === temporaryMayRemain) console.error(temporaryMayRemain.message);
  else console.error(options && error.message !== usage ? 'Could not safely read the inputs or write the measurement file.' : usage);
  process.exitCode = 1;
} finally {
  for (const place of options?.places ?? []) {
    if (place.fd !== undefined) fs.closeSync(place.fd);
  }
}
