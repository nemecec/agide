import type { CopyItemId, CopyPreview } from '../../../core/setup/types';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Chip } from '../../ui/Chip';
import { Hint } from '../../ui/Hint';
import { CopyButton } from './CopyButton';
import { itemNote, linkNote, referencesSentence, serverNote, tickableLinkIds, toggle, type CopyChoice } from './copyModel';

interface CommandRow {
  readonly key: string;
  readonly name: string;
  readonly command: string | undefined;
  readonly note: string | undefined;
}

/** The checklist of a preview: what to copy, which servers, the plugin commands, and "Replace what exists". It shows names and flags, never a value. */
export function CopyPreviewView({ preview, choice, busy, refreshing = false, onChange, onApply }: { readonly preview: CopyPreview; readonly choice: CopyChoice; readonly busy: boolean; readonly refreshing?: boolean; readonly onChange: (choice: CopyChoice) => void; readonly onApply: () => void }) {
  const references = preview.settings === undefined ? undefined : referencesSentence(preview.settings.sourcePathReferences);
  const commands: CommandRow[] = [
    ...preview.marketplaces.map((marketplace) => ({ key: `marketplace:${marketplace.name}`, name: `Marketplace ${marketplace.name}`, command: marketplace.command, note: marketplace.note })),
    ...preview.plugins.map((plugin) => ({ key: `plugin:${plugin.id}`, name: `Plugin ${plugin.id}`, command: plugin.command, note: plugin.note })),
  ];
  const nothing = choice.items.length === 0 && choice.servers.length === 0;
  const links = preview.outsideLinks;
  const tickable = tickableLinkIds(preview);
  const allTicked = tickable.every((id) => choice.outsideLinks.includes(id));
  const tickItem = (id: CopyItemId, on: boolean): void => onChange({ ...choice, items: toggle(choice.items, id, on) });

  return (
    <div className="setup-preview" data-testid="setup-copy-preview">
      {preview.items.length === 0 ? <Hint>This folder holds none of the items that can be copied.</Hint> : null}
      {preview.items.length === 0 ? null : (
        <fieldset className="setup-group">
          <legend className="setup-legend">Files and folders</legend>
          {preview.items.map((item) => (
            <Checkbox key={item.id} checked={choice.items.includes(item.id)} onCheckedChange={(on) => tickItem(item.id, on)} label={item.id} description={`${itemNote(item)}${preview.outsideLinks.some((link) => link.item === item.id && !choice.outsideLinks.includes(link.id)) ? '. Linked content is omitted unless you tick its link below.' : ''}`} data-testid={`setup-copy-item-${item.id}`} />
          ))}
        </fieldset>
      )}

      {preview.settings === undefined ? null : (
        <div className="setup-group" data-testid="setup-copy-env">
          <p className="setup-legend">Environment names in settings.json</p>
          {preview.settings.unreadable ? <Hint>settings.json is not valid JSON, so its names cannot be listed and paths in it cannot be rewritten.</Hint> : null}
          {preview.settings.envNames.length === 0 && !preview.settings.unreadable ? <Hint>None.</Hint> : null}
          <ul className="setup-names">
            {preview.settings.envNames.map((entry) => (
              <li key={entry.name}>
                <code>{entry.name}</code>
                {entry.secretLike ? <Chip tone="warning" label="may hold a secret" /> : null}
              </li>
            ))}
          </ul>
          {references === undefined ? null : <Hint data-testid="setup-copy-references">{references}</Hint>}
        </div>
      )}

      {preview.mcpServers.length === 0 && !preview.mcpUnreadable ? null : (
        <fieldset className="setup-group">
          <legend className="setup-legend">MCP servers</legend>
          {preview.mcpUnreadable ? <Hint>The file that holds the servers could not be read.</Hint> : null}
          {preview.mcpServers.map((server) => (
            <Checkbox
              key={server.name}
              checked={choice.servers.includes(server.name)}
              onCheckedChange={(on) => onChange({ ...choice, servers: toggle(choice.servers, server.name, on) })}
              label={server.name}
              description={serverNote(server)}
              data-testid={`setup-copy-server-${server.name}`}
            />
          ))}
        </fieldset>
      )}

      {links.length === 0 ? null : (
        <fieldset className="setup-group" data-testid="setup-copy-links">
          <legend className="setup-legend">Links out of their folder</legend>
          <Hint>A link that leaves its folder is copied as a copy of the files it points to, so tick only what you want in this profile.</Hint>
          <div className="setup-actions">
            <Button variant="quiet" size="sm" data-testid="setup-copy-links-all" disabled={allTicked} focusableWhenDisabled onClick={() => onChange({ ...choice, outsideLinks: [...new Set([...choice.outsideLinks, ...tickable])] })}>
              Tick all that can be copied
            </Button>
          </div>
          {links.map((link) => (
            <Checkbox
              key={link.id}
              checked={choice.outsideLinks.includes(link.id)}
              disabled={link.refused !== undefined}
              onCheckedChange={(on) => onChange({ ...choice, outsideLinks: toggle(choice.outsideLinks, link.id, on) })}
              label={link.name}
              description={linkNote(link)}
              data-testid={`setup-copy-link-${link.id}`}
            />
          ))}
        </fieldset>
      )}

      {commands.length === 0 ? null : (
        <div className="setup-group" data-testid="setup-copy-plugins">
          <p className="setup-legend">Plugins</p>
          <Hint>Plugins are not copied. The commands below add them to this profile. They run in your own Terminal; Agide does not run them.</Hint>
          <ul className="setup-commands">
            {commands.map((row) => (
              <li key={row.key} className="setup-command-row">
                <span className="setup-command-name">{row.name}</span>
                {row.command === undefined ? null : (
                  <>
                    <code className="setup-command-text">{row.command}</code>
                    <CopyButton text={row.command} what={`the command for ${row.name}`} />
                  </>
                )}
                {row.note === undefined ? null : <Hint>{row.note}</Hint>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Checkbox checked={choice.replace} onCheckedChange={(on) => onChange({ ...choice, replace: on })} label="Replace what exists" description="Without this, a file or server that this profile has already stays as it is." data-testid="setup-copy-replace" />
      <div className="setup-actions">
        <Button variant="primary" data-testid="setup-copy-apply" loading={busy} disabled={busy || refreshing || nothing} focusableWhenDisabled onClick={onApply}>
          {busy ? 'Copying…' : refreshing ? 'Reading…' : 'Copy'}
        </Button>
        {nothing ? <Hint>Tick something to copy.</Hint> : null}
      </div>
    </div>
  );
}
