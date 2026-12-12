import { summaryTextOf } from '../summary/summaryText';
import type { QuickbarEntry, QuickbarFacts, QuickbarTarget } from './allowList';
import { QUICKBAR_REASON_MAX_CHARS } from './types';

/**
 * The preview line of a proposal: the entry's template over the validated input and the node facts. The template is app
 * text and shows each value through `summaryTextOf`; no text of the model is used except values the input holds.
 */
export const previewOf = (entry: QuickbarEntry, input: Record<string, unknown>, target: QuickbarTarget, facts: QuickbarFacts): string => entry.preview(input, target, facts);

/** The model's reason as the bar shows it: plain text on one line, hidden characters escaped, at most 120 characters. */
export const reasonText = (reason: string): string => summaryTextOf(reason, QUICKBAR_REASON_MAX_CHARS);
