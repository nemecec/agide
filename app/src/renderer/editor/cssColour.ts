/**
 * Colours as the page draws them. The theme bridge reads the computed colour of an element, and a browser serializes it as a
 * legacy colour function or, for a `color-mix` result, as `color(srgb ...)`. Monaco takes `#rrggbbaa` only.
 */
export interface Rgba {
  /** Red, green and blue from 0 to 255. */
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** Opacity from 0 to 1. */
  readonly a: number;
}

const FUNCTION_FORM = /^(rgba?|color)\(\s*(.+?)\s*\)$/iu;
const SEPARATORS = /[\s,/]+/u;

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** A number or a percentage of `full`; `none` reads as zero. */
function component(text: string, full: number): number | undefined {
  if (text === 'none') return 0;
  const value = Number.parseFloat(text);
  if (Number.isNaN(value)) return undefined;
  return text.endsWith('%') ? (value / 100) * full : value;
}

/** The colour a computed style names, or undefined for a form the bridge does not know. */
export function parseCssColour(text: string): Rgba | undefined {
  const match = FUNCTION_FORM.exec(text.trim());
  if (match === null) return undefined;
  const kind = (match[1] ?? '').toLowerCase();
  let parts = (match[2] ?? '').toLowerCase().split(SEPARATORS).filter((part) => part !== '');
  const scale = kind === 'color' ? 255 : 1;
  if (kind === 'color') {
    if (parts[0] !== 'srgb') return undefined;
    parts = parts.slice(1);
  }
  const [red, green, blue, alpha] = parts;
  if (red === undefined || green === undefined || blue === undefined || parts.length > 4) return undefined;
  const channels = [red, green, blue].map((part) => component(part, kind === 'color' ? 1 : 255));
  const opacity = alpha === undefined ? 1 : component(alpha, 1);
  if (channels.some((value) => value === undefined) || opacity === undefined) return undefined;
  const [r, g, b] = channels.map((value) => clamp((value ?? 0) * scale, 0, 255));
  return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: clamp(opacity, 0, 1) };
}

const hexByte = (value: number): string => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, '0');

/** `#rrggbbaa`, the form Monaco's `defineTheme` takes. */
export const toMonacoColour = (colour: Rgba): string => `#${hexByte(colour.r)}${hexByte(colour.g)}${hexByte(colour.b)}${hexByte(colour.a * 255)}`;

/** Reads `#rrggbbaa` (or `#rrggbb`) back into channels. */
export function parseMonacoColour(text: string): Rgba | undefined {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/iu.exec(text);
  if (match === null) return undefined;
  const [, red, green, blue, alpha] = match;
  return { r: Number.parseInt(red ?? '0', 16), g: Number.parseInt(green ?? '0', 16), b: Number.parseInt(blue ?? '0', 16), a: alpha === undefined ? 1 : Number.parseInt(alpha, 16) / 255 };
}

/**
 * The sRGB mix of `percent` of `b` into `a`, channel by channel as `color-mix(in srgb, ...)` does for colours without
 * transparency; an empty or unreadable input gives an empty answer, so the caller leaves the colour out.
 */
export function mixMonacoColours(a: string, b: string, percent: number): string {
  const from = parseMonacoColour(a);
  const to = parseMonacoColour(b);
  if (from === undefined || to === undefined) return '';
  const share = clamp(percent, 0, 100) / 100;
  const blend = (x: number, y: number): number => x + (y - x) * share;
  return toMonacoColour({ r: blend(from.r, to.r), g: blend(from.g, to.g), b: blend(from.b, to.b), a: blend(from.a, to.a) });
}
