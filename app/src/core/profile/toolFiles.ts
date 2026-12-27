import { closeSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProfilePaths } from './paths';
import { ensureDir, readOwnRegularFile, writeFileAtomic } from './fsio';
import { ProfileError, type ProfileSettings } from './types';

const hasControlCharacter = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

function assertSingleLine(label: string, value: string): void {
  if (hasControlCharacter(value)) throw new ProfileError('invalid', `${label} holds a control character`);
}

/** A git config value in double quotes. */
const gitQuote = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/** A word for a POSIX shell in single quotes. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** An ssh_config argument in double quotes. */
const sshQuote = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/** `GIT_CONFIG_GLOBAL` of an isolated profile (design 0022 section 1). */
export function renderGitConfig(settings: ProfileSettings, paths: { tools: Pick<ProfilePaths['tools'], 'sshConfig'> }): string {
  const lines = ['[user]', '\tuseConfigOnly = true'];
  if (settings.tools.mode === 'isolated' && settings.tools.git) {
    const { userName, userEmail } = settings.tools.git;
    assertSingleLine('git user name', userName);
    assertSingleLine('git user e-mail', userEmail);
    lines.push(`\tname = ${gitQuote(userName)}`, `\temail = ${gitQuote(userEmail)}`);
  }
  assertSingleLine('ssh config path', paths.tools.sshConfig);
  lines.push(
    '[credential]',
    // An empty entry clears the helpers of the system file, such as the macOS Keychain helper.
    '\thelper =',
    '\thelper = !gh auth git-credential',
    '[core]',
    `\tsshCommand = ${gitQuote(`ssh -F ${shellQuote(paths.tools.sshConfig)}`)}`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * The file `ssh -F` reads. `IdentitiesOnly` alone does not stop ssh from offering the default key files, so a
 * profile without a key names an identity file that does not exist.
 */
export function renderSshConfig(settings: ProfileSettings, paths: ProfilePaths): string {
  const ssh = settings.tools.mode === 'isolated' ? settings.tools.ssh : undefined;
  const socket = ssh ? ssh.agentSocket : 'none';
  const identityFile = ssh ? ssh.publicKeyFile : `${dirname(paths.tools.sshConfig)}/no-identity`;
  for (const value of [socket, identityFile]) assertSingleLine('ssh config value', value);
  return ['Host *', `\tIdentityAgent ${ssh ? sshQuote(socket.replaceAll('%', '%%')) : 'none'}`, `\tIdentityFile ${sshQuote(identityFile.replaceAll('%', '%%'))}`, '\tIdentitiesOnly yes', ''].join('\n');
}

const BEGIN = '# BEGIN AGIDE\n';
const END = '# END AGIDE\n';
const writeProblems = new Map<string, string>();
const observedLocks = new Map<string, number>();

export const gitLockObserved = (path: string): boolean => observedLocks.has(path);

/** A reason for leaving the existing Git file untouched. */
export function gitConfigProblem(path: string, expected?: string, checkLock = true): string | undefined {
  try {
    try { if (checkLock && lstatSync(`${path}.lock`)) {
      const since = observedLocks.get(path) ?? Date.now();
      observedLocks.set(path, since);
      if (Date.now() - since >= 150) return 'The profile gitconfig is locked. Close Git commands using this profile; if none are running, remove gitconfig.lock and restart the app.';
    } } catch { observedLocks.delete(path); }
    const info = lstatSync(path);
    const text = readOwnRegularFile(path, { maxBytes: 1024 * 1024 });
    if (text?.startsWith('\uFEFF')) return 'The profile gitconfig starts with a BOM. Keep a backup, remove the BOM in a text editor, and restart the app.';
    if (text !== undefined && writeProblems.get(path) === text) return 'The profile gitconfig cannot be updated without losing entries. Keep a backup, repair the file, and restart the app.';
    const lines = text === undefined ? undefined : gitLines(text);
    const values = lines === undefined ? undefined : gitValues(lines);
    let inside = !text?.includes('# BEGIN AGIDE');
    const generatedLines = lines?.filter((line) => {
      const marker = line.text.trim();
      if (marker === '# BEGIN AGIDE') { inside = true; return false; }
      if (marker === '# END AGIDE') { inside = false; return false; }
      return inside && !(line.section === 'credential' && line.key === 'helper' && line.value !== '' && line.value !== '!gh auth git-credential');
    });
    const appValues = generatedLines === undefined ? undefined : gitValues(generatedLines);
    if (expected !== undefined && text !== undefined && [...gitValues(gitLines(expected))].some(([key, value]) => (!appValues?.has(key) || appValues.get(key) !== value || (['user.name', 'user.email'].includes(key) && values?.get(key) !== value)))) return 'The profile gitconfig does not match the settings. Check file permissions and restart the app to apply the settings.';
    if (!info.isFile() || (info.mode & 0o444) === 0 || text === undefined || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return 'The profile gitconfig must be a readable regular UTF-8 text file of at most 1 MiB. Keep a backup, repair the file, and restart the app.';
  } catch (error) {
    if (error instanceof SyntaxError) return 'The profile gitconfig cannot be parsed. Keep a backup, repair the file, and restart the app.';
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && expected !== undefined) return 'The profile gitconfig is missing. Restart the app to create it.';
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'The profile gitconfig cannot be read. Check its permissions and restart the app.';
  }
  return undefined;
}

interface GitLine { text: string; header?: string; section: string; key?: string; value?: string | undefined }

function gitValues(lines: GitLine[]): Map<string, string | undefined> {
  return new Map(lines.filter((line) => line.key).map((line) => [`${line.section}.${line.key}`, line.value]));
}

function gitLines(text: string): GitLine[] {
  const result: GitLine[] = [];
  let section = '';
  let logical = '';
  let flattened = '';
  let quoted = false;
  for (const physical of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    logical += physical;
    let escaped = false;
    for (const char of physical.replace(/\r?\n$/, '')) {
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (!quoted && (char === '#' || char === ';')) break;
      if (char === '"') quoted = !quoted;
    }
    const content = physical.replace(/\r?\n$/, '');
    flattened += escaped ? content.slice(0, -1) : physical;
    if (escaped || quoted) continue;
    const flat = flattened.replace(/\r?\n$/, '');
    flattened = '';
    const match = flat.match(/^\s*(\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\])/);
    if (match) section = match[2]!.toLowerCase() + (match[3] === undefined ? '' : ` "${match[3]}"`);
    const entry = (match ? flat.slice(match[0].length) : flat).trim();
    let key: string | undefined;
    let value: string | undefined;
    if (entry !== '' && !/^[#;]/.test(entry)) {
      const field = entry.match(/^([A-Za-z][A-Za-z0-9-]*)(?:\s*=\s*(.*)|\s*)$/s);
      if (!field || !section) throw new SyntaxError('Invalid Git entry');
      key = field[1]!.toLowerCase();
      if (field[2] !== undefined) {
        let decoded = '';
        let pending = '';
        let inQuote = false;
        const raw = field[2];
        for (let i = 0; i < raw.length; i += 1) {
          const char = raw[i]!;
          if (!inQuote && /[#;]/.test(char)) break;
          if (char === '"') { inQuote = !inQuote; continue; }
          if (char === '\\') {
            const next = raw[++i];
            const escapes: Record<string, string> = { n: '\n', t: '\t', b: '\b', '\\': '\\', '"': '"' };
            if (next === undefined || escapes[next] === undefined) throw new SyntaxError('Invalid Git escape');
            decoded += pending + escapes[next]; pending = '';
          } else if (!inQuote && /\s/.test(char)) pending += char;
          else { decoded += pending + char; pending = ''; }
        }
        if (inQuote) throw new SyntaxError('Invalid Git quote');
        value = decoded;
      }
    }
    result.push({ text: logical, section, ...(match ? { header: match[1]! } : {}), ...(key ? { key, value } : {}) });
    logical = '';
  }
  if (logical) throw new SyntaxError('Incomplete Git entry');
  return result;
}

export function updateGitConfig(previous: string, generated: string): string {
  if (previous.startsWith('\uFEFF')) return previous;
  const owned = new Set(gitLines(generated).filter((line) => line.key).map((line) => `${line.section}.${line.key}`));
  const lines = gitLines(previous);
  let retained = '';
  let inside = false;
  let endMissing = false;
  let section = '';
  let outputSection = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const marker = line.text.replace(/\r?\n$/, '');
    if (marker === '# BEGIN AGIDE') {
      inside = true;
      endMissing = lines.slice(index + 1).find((next) => /^# (BEGIN|END) AGIDE(?:\r?\n)?$/.test(next.text))?.text.replace(/\r?\n$/, '') !== '# END AGIDE';
      continue;
    }
    if (inside && marker === '# END AGIDE') { inside = false; continue; }
    if (line.header) section = line.header;
    if (inside) {
      const appLine = (line.key !== undefined && owned.has(`${line.section}.${line.key}`) && !(line.section === 'credential' && line.key === 'helper' && line.value !== '' && line.value !== '!gh auth git-credential')) || (line.header !== undefined && ['user', 'credential', 'core'].includes(line.section) && line.key === undefined) || marker === '# The app writes this block.';
      if (appLine) continue;
      if (endMissing) inside = false;
    }
    if (line.section === 'user' && (line.key === 'name' || line.key === 'email') && owned.has(`user.${line.key}`)) continue;
    if (section !== outputSection && !line.header && line.key !== undefined) retained += section + '\n';
    retained += line.text;
    if (line.header || line.key) outputSection = section;
  }
  // Unmarked files from profile creation use the same generated sections.
  if (!previous.includes('# BEGIN AGIDE') && previous.startsWith('[user]\n\tuseConfigOnly = true\n')) {
    const end = previous.match(/^[\s\S]*?\tsshCommand = [^\n]*\n/)?.[0].length;
    if (end !== undefined) return updateGitConfig(BEGIN + previous.slice(0, end) + END + previous.slice(end), generated);
  }
  const next = BEGIN + '# The app writes this block.\n' + generated + END + retained;
  const foreign = lines.filter((line) => line.key && !owned.has(`${line.section}.${line.key}`));
  const written = gitLines(next).filter((line) => line.key && !owned.has(`${line.section}.${line.key}`));
  if (JSON.stringify(foreign.map(({ section, key, value }) => [section, key, value])) !== JSON.stringify(written.map(({ section, key, value }) => [section, key, value]))) throw new SyntaxError('Git entries would be lost');
  return next;
}

/** Creates the tool directories and writes the generated files of an isolated profile. */
export function writeToolFiles(settings: ProfileSettings, paths: ProfilePaths): void {
  if (settings.tools.mode !== 'isolated') return;
  const gitConfig = renderGitConfig(settings, paths);
  const sshConfig = renderSshConfig(settings, paths);
  for (const dir of [dirname(paths.tools.gitconfig), paths.tools.gh, paths.tools.docker, dirname(paths.tools.awsConfig)]) ensureDir(dir);
  writeFileAtomic(paths.tools.sshConfig, sshConfig);
  const lock = `${paths.tools.gitconfig}.lock`;
  let fd: number | undefined;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { fd = openSync(lock, 'wx', 0o600); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (fd === undefined) return;
  try {
    writeProblems.delete(paths.tools.gitconfig);
    if (gitConfigProblem(paths.tools.gitconfig, undefined, false) !== undefined) return;
    const previous = readOwnRegularFile(paths.tools.gitconfig, { maxBytes: 1024 * 1024 });
    if (previous === undefined) {
      try { lstatSync(paths.tools.gitconfig); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
    }
    try {
      const next = updateGitConfig(previous ?? '', gitConfig);
      writeFileAtomic(paths.tools.gitconfig, next);
      writeProblems.delete(paths.tools.gitconfig);
    } catch (error) {
      if (error instanceof SyntaxError && previous !== undefined) writeProblems.set(paths.tools.gitconfig, previous);
      throw error;
    }
  } catch {
    // Setup reports an unreadable Git file without preventing the profile from opening.
  } finally { closeSync(fd); unlinkSync(lock); }
}
