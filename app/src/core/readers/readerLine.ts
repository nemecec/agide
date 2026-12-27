import { plainLine } from '../window/plainLine';
import { summaryTextOf } from '../summary/summaryText';
export function readerLine(value: string | null): string | null { return value === null ? null : plainLine(summaryTextOf(value, 60)) || null; }
