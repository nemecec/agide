import { describe, expect, it } from 'vitest';
import { mixMonacoColours, parseCssColour, parseMonacoColour, toMonacoColour } from './cssColour';

describe('parseCssColour', () => {
  it('reads the legacy colour function with commas and with spaces', () => {
    expect(parseCssColour('rgb(255, 128, 0)'), 'commas').toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseCssColour('rgba(10, 20, 30, 0.5)'), 'with alpha').toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColour('rgb(10 20 30 / 25%)'), 'spaces and a percentage alpha').toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
  });

  it('reads the srgb form that a browser gives a colour mix', () => {
    const mixed = parseCssColour('color(srgb 0.113725 0.113725 0.121569 / 0.06)');
    expect(mixed?.r, 'red scaled to 255').toBeCloseTo(29, 0);
    expect(mixed?.b, 'blue scaled to 255').toBeCloseTo(31, 0);
    expect(mixed?.a, 'opacity as given').toBe(0.06);
    expect(parseCssColour('color(srgb 1 0 0)'), 'no alpha is opaque').toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseCssColour('color(srgb none 0.5 100%)'), 'none is zero and a percentage is a share').toMatchObject({ r: 0, b: 255 });
  });

  it('clamps channels and refuses forms it does not know', () => {
    expect(parseCssColour('rgb(300, -4, 0)'), 'out of range').toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseCssColour('color(display-p3 1 0 0)'), 'another colour space').toBeUndefined();
    expect(parseCssColour('red'), 'a name').toBeUndefined();
    expect(parseCssColour('rgb(1, 2)'), 'too few channels').toBeUndefined();
    expect(parseCssColour('rgb(1, 2, 3, 4, 5)'), 'too many channels').toBeUndefined();
    expect(parseCssColour('rgb(a, b, c)'), 'not numbers').toBeUndefined();
    expect(parseCssColour(''), 'empty').toBeUndefined();
  });
});

describe('Monaco colours', () => {
  it('write channels as eight hex digits and read them back', () => {
    expect(toMonacoColour({ r: 255, g: 128, b: 0, a: 1 }), 'opaque orange').toBe('#ff8000ff');
    expect(toMonacoColour({ r: 29.4, g: 0, b: 0, a: 0.06 }), 'rounded, with alpha').toBe('#1d00000f');
    expect(parseMonacoColour('#ff8000ff'), 'eight digits').toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseMonacoColour('#ff8000'), 'six digits are opaque').toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseMonacoColour('rgb(1, 2, 3)'), 'not a hex colour').toBeUndefined();
  });

  it('mix a share of the second colour into the first, channel by channel', () => {
    expect(mixMonacoColours('#000000ff', '#ffffffff', 20), 'a fifth of white into black').toBe('#333333ff');
    expect(mixMonacoColours('#102030ff', '#102030ff', 50), 'the same colour stays').toBe('#102030ff');
    expect(mixMonacoColours('#000000ff', '#ffffffff', 0), 'none of the second').toBe('#000000ff');
    expect(mixMonacoColours('#000000ff', '#ffffffff', 100), 'all of the second').toBe('#ffffffff');
    expect(mixMonacoColours('#000000ff', '#ffffffff', 250), 'a share over a hundred is a hundred').toBe('#ffffffff');
    expect(mixMonacoColours('#808080ff', '#a0a0a0ff', 200), 'twice the share of the second is all of it, not twice the distance').toBe('#a0a0a0ff');
    expect(mixMonacoColours('#808080ff', '#a0a0a0ff', -100), 'a negative share is none of it').toBe('#808080ff');
  });

  it('answer with nothing when an input is missing, so the caller leaves the colour out', () => {
    expect(mixMonacoColours('', '#ffffffff', 20), 'no first colour').toBe('');
    expect(mixMonacoColours('#000000ff', 'nope', 20), 'no second colour').toBe('');
  });
});
