/** A report file that breaks a rule: it counts as no report. The rule is app text and never holds report text. */
export class ReportRefused extends Error {
  constructor(readonly rule: string) {
    super(rule);
    this.name = 'ReportRefused';
  }
}

/** A limit of the whole read: the read ends there and its result is partial. The limit is app text. */
export class ReadStopped extends Error {
  constructor(readonly limit: string) {
    super(limit);
    this.name = 'ReadStopped';
  }
}
