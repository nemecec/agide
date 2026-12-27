import { describe, expect, it } from 'vitest';
import { claudeJsonPath, readJsonObject } from './claudeJson';
import { MemoryClaudeFs } from './MemoryClaudeFs';

const files = (): MemoryClaudeFs => {
  const fs = new MemoryClaudeFs();
  fs.ensureDir('/home/.claude');
  return fs;
};

describe('readJsonObject', () => {
  it('reads a file with a malformed byte as the CLI does, so one bad byte in the history hides no server', () => {
    const fs = files();
    const bytes = Buffer.concat([Buffer.from('{"history":"'), Buffer.from([0xff]), Buffer.from('","mcpServers":{"docs":{"command":"docs-server"}}}')]);
    fs.writeNew('/home/.claude.json', bytes, 0o600);
    const read = readJsonObject(fs, '/home/.claude.json', 1_000);
    expect(read.kind === 'ok' ? read.value['mcpServers'] : read.kind, 'the servers of the file').toEqual({ docs: { command: 'docs-server' } });
  });
});

describe('claudeJsonPath', () => {
  it('names the file beside the default folder for a read that follows no link, also when it is absent', () => {
    const fs = files();
    expect(claudeJsonPath(fs, '/home', '/home/.claude', { noFollow: true }), 'the caller finds out that it is missing').toBe('/home/.claude.json');
    expect(claudeJsonPath(fs, '/home', '/home/.claude'), 'other reads look inside the folder').toBe('/home/.claude/.claude.json');
  });
});

it('refuses JSON that grows beyond the cap after stat', () => {
  const fs = files();
  const path = '/home/.claude.json';
  fs.writeNew(path, Buffer.from('{}'), 0o600);
  const readFile = fs.readFile.bind(fs);
  fs.readFile = name => {
    fs.writeReplace(path, Buffer.from('{"large":"value"}'), 0o600);
    return readFile(name);
  };
  expect(readJsonObject(fs, path, 2), 'the bytes read must also fit the cap').toEqual({ kind: 'unreadable' });
});
