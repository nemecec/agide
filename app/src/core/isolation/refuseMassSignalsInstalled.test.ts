import { describe, expect, it } from 'vitest';

/**
 * This file imports nothing from `refuseMassSignals.setup.ts`: importing that module installs the wrapper, and the
 * check would then pass whether or not the vitest configuration loads the setup file. The mark is read by its name.
 */
const INSTALLED = Symbol.for('agide.refuseMassSignals');

describe('the net against signals to every process', () => {
  it('is installed in every test process by the setupFiles of the vitest configuration, before the test file runs', () => {
    expect((process.kill as unknown as Record<symbol, boolean | undefined>)[INSTALLED], 'process.kill carries the mark of the setup file').toBe(true);
  });
});
