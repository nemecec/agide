/**
 * Sizes and counts of the editor, the review threads and the send-back (0047 sections 5.2, 5.4, 5.8 and 5.12). They are
 * contract values: the stores, the pure thread modules, the commands and the views read them from here.
 */
export const EDITOR_LIMITS = {
  /** Files over this many bytes open as plain text; Monarch tokenizing stays off. */
  highlightMaxBytes: 2 * 1024 * 1024,
  /** The largest file the file editor opens for editing (0044 `maxFileBytes`). */
  fileMaxBytes: 5 * 1024 * 1024,
  /** The largest blob of a changeset that `review_file_text` returns. */
  reviewMaxBytes: 5 * 1024 * 1024,
  /** Models alive at once in one renderer. */
  maxModels: 20,
  /** Lines in one thread range. */
  rangeMaxLines: 200,
  /** A hunk of at most this many lines is the whole context of a thread inside it. */
  wholeHunkMaxLines: 30,
  /** Lines of context before and after the range when the whole hunk is too long. */
  contextLines: 5,
  /** Selected lines kept in a snapshot; the middle of a longer range is elided. */
  selectedMaxLines: 40,
  /** Selected lines kept at each end of an elided range. */
  elidedKeep: 20,
  /** Characters of one snapshot line. */
  lineMaxChars: 300,
  /** Characters of one snapshot as the store keeps it. */
  snapshotMaxChars: 6_000,
  /** Lines the lexical symbol rule scans upward. */
  symbolScanLines: 400,
  /** Characters of one message of the user in a thread. */
  userMessageMaxChars: 4_000,
  /** Characters of one reply of an agent. */
  replyMaxChars: 1_000,
  /** Replies in one `report_outcome` call. */
  repliesMax: 50,
  /** Characters of one send-back message. */
  sendBackMaxChars: 40_000,
  /** Characters of the block of one thread in a send-back. */
  threadBlockMaxChars: 6_000,
  /** Selected lines kept at each end when a send-back cuts a thread's selection. */
  sendBackSelectedKeep: 5,
} as const;
