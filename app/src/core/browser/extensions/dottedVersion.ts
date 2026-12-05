const DOTTED = /^\d{1,9}(\.\d{1,9}){0,3}$/;

/** The largest part of a version: Chrome refuses a larger one. */
const VERSION_PART_LIMIT = 65535;

/** One to four numeric parts of at most 65535 each, at most 32 characters. Kept apart from the rules that need Node, so the schemas can use it in the renderer. */
export const isDottedVersion = (version: string): boolean => version.length <= 32 && DOTTED.test(version) && version.split('.').every((part) => Number(part) <= VERSION_PART_LIMIT);
