/**
 * The names of a Claude configuration directory that change what a later session loads, also one without a sandbox. A
 * session under `srt` reads them and cannot write them. The list leaves out what the CLI writes (`.claude.json`,
 * `shell-snapshots`, `session-env`) and what it may write (`jobs`, `daemon`, `daemon.json`, `remote-settings.json`; 0022).
 */
export const CLAUDE_CONFIG_PROTECTED: readonly string[] = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json', 'commands', 'agents', 'skills', 'plugins', 'hooks', 'output-styles', 'rules'];

/**
 * What a reviewer started with `--setting-sources user` loads from a Claude configuration directory. A change after the
 * start of a swarm stops its reviewers, so a file that the CLI may write itself has no place here.
 */
export const CLAUDE_CONFIG_REVIEWED: readonly string[] = ['CLAUDE.md', 'settings.json', 'settings.local.json', 'plugins/installed_plugins.json', 'skills', 'agents', 'commands', 'output-styles', 'hooks', 'rules'];
