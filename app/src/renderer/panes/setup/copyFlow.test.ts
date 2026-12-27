import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeRig, write } from '../../../core/setup/copy/copyFixtures';
import { CopyEngine } from '../../../core/setup/copy/CopyEngine';
import { nodeCopyFs } from '../../../core/setup/copy/fsPort';
import { removeTempDirs } from '../../../core/fixtures/tempTrees';
import { applyInput, defaultChoice } from './copyModel';
afterEach(removeTempDirs);
  it('retains the typed source through the view input', () => {
    const rig = makeRig();
    const alias = join(rig.home, 'alias');
    symlinkSync(rig.source, alias);
    write(join(rig.source, 'settings.json'), JSON.stringify({ command: `${alias}/hooks/pre.sh` }));
    const preview = rig.engine.preview({ source: alias });
    const result = rig.engine.apply(applyInput(preview, defaultChoice(preview)));
    expect(result.hookPathsRewritten).toBe(1);
  });
describe('copy through the view input', () => {
  it('copies a hook through profiles with spaces in their paths', () => {
    const rig = makeRig();
    const firstTarget = join(rig.root, 'Application Support/first');
    const secondTarget = join(rig.root, 'Application Support/second');
    const engine = (target: string) => new CopyEngine({ fs: nodeCopyFs, home: rig.home, env: {}, now: () => new Date(), target: () => target, others: () => [], hasRunningSession: () => false });
    const first = engine(firstTarget);
    const preview = first.preview({ source: rig.source });
    first.apply(applyInput(preview, defaultChoice(preview)));
    const second = engine(secondTarget);
    const next = second.preview({ source: firstTarget });
    expect(next.settings?.sourcePathReferences).toBe(1);
    expect(second.apply(applyInput(next, defaultChoice(next))).hookPathsRewritten).toBe(1);
    expect(readFileSync(join(secondTarget, 'settings.json'), 'utf8')).not.toContain('Support/first');
  });
  it('refuses a source link that points elsewhere after preview', () => {
    const rig = makeRig();
    const alias = join(rig.root, 'alias');
    const other = join(rig.root, 'other');
    write(join(other, 'CLAUDE.md'), 'other');
    symlinkSync(rig.source, alias);
    const preview = rig.engine.preview({ source: alias });
    unlinkSync(alias);
    symlinkSync(other, alias);
    expect(() => rig.engine.apply(applyInput(preview, defaultChoice(preview)))).toThrow('source link changed');
  });
});