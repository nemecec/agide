import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller } from '../commands/types';
import { removeTrees } from '../fixtures/tempTrees';
import { registerThemeCommands } from './commands';
import { ThemeService } from './service';

const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };

describe('theme_import of a file that is not JSON', () => {
  let dir: string;
  let service: ThemeService;
  let commands: CommandRegistry;
  const text = 'account 4711 of another folder';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agide-theme-agent-'));
    service = new ThemeService({ dataDir: dir });
    commands = new CommandRegistry();
    registerThemeCommands(commands, service);
    writeFileSync(join(dir, 'ledger.json'), text);
  });
  afterEach(() => {
    service.dispose();
    removeTrees(dir);
  });

  it('tells an agent that names a path nothing of the content', async () => {
    const result = await commands.invoke('theme_import', { path: join(dir, 'ledger.json') }, agent);
    expect(result, 'the import is refused').toMatchObject({ ok: false, error: { code: 'invalid_input', message: 'The theme file is not valid JSON. Use a valid JSON or JSONC theme file.' } });
    expect(JSON.stringify(result), 'neither the message nor the details quote the file').not.toContain('account');
  });

  it('keeps parse errors free of file content for the user and supplied data', async () => {
    const data = Buffer.from(text).toString('base64');
    expect(await commands.invoke('theme_import', { path: join(dir, 'ledger.json') }, { kind: 'ui' }), 'the user').toMatchObject({ error: { message: 'The theme file is not valid JSON. Use a valid JSON or JSONC theme file.' } });
    expect(await commands.invoke('theme_import', { data }, agent), 'the content of the agent').toMatchObject({ error: { message: 'The theme file is not valid JSON. Use a valid JSON or JSONC theme file.' } });
  });
});
