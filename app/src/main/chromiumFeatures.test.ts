import { describe, expect, it } from 'vitest';
import { disableFeatures } from './chromiumFeatures';

/** A command line as Chromium keeps it: a switch given again replaces its value, and an absent one reads as empty. */
function commandLine(given?: string) {
  const switches = new Map<string, string>(given === undefined ? [] : [['disable-features', given]]);
  return {
    getSwitchValue: (name: string): string => switches.get(name) ?? '',
    appendSwitch: (name: string, value = ''): void => void switches.set(name, value),
  };
}

describe('disableFeatures', () => {
  it('turns off the database of visited sites, whose close holds up the end of the process', () => {
    const line = commandLine();
    disableFeatures(line);
    expect(line.getSwitchValue('disable-features'), 'the only disabled feature').toBe('DIPS');
  });

  it('keeps the features that the command line disables already', () => {
    const line = commandLine('PaintHolding,OptimizationHints');
    disableFeatures(line);
    expect(line.getSwitchValue('disable-features'), 'the given features and the one of the app').toBe('PaintHolding,OptimizationHints,DIPS');
  });

  it('names a feature once', () => {
    const line = commandLine('DIPS,PaintHolding');
    disableFeatures(line);
    expect(line.getSwitchValue('disable-features'), 'no feature twice').toBe('DIPS,PaintHolding');
  });
});
