import { describe, expect, it } from 'vitest';
import { projectFolderOf } from './projectFolder';

const root = '/private/tmp/agide-probe-names/';
const prefix = '-private-tmp-agide-probe-names-';

describe('the Claude project folder for a real working directory', () => {
  it.each([
    [root + 'c'.repeat(169), prefix + 'c'.repeat(169)],
    [root + 'd'.repeat(170), prefix + 'd'.repeat(169) + '-oz80w0'],
    [root + 'b'.repeat(200), prefix + 'b'.repeat(169) + '-5ozlkw'],
    [root + 'é😀x.y', prefix + '---x-y'],
  ])('maps %s to its CLI folder', (cwd, expected) => {
    expect(projectFolderOf(cwd), 'the folder name recorded by the CLI').toBe(expected);
  });
});
