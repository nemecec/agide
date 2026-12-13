const PREFIX_CHARS = 512;

// Read the envelope and a text prefix. Record metadata can follow a multi-slice body.
export class SkippedResult {
  private depth = 0;
  private readonly path: string[] = [];
  private key = '';
  private token = '';
  private limit = PREFIX_CHARS;
  private overflow = false;
  private quoted = false;
  private escaped = false;
  private value = false;
  private user = false;
  private meta = false;
  private hasResult = false;
  private blockType = '';
  private blockText = '';
  private prefix = '';
  private id = '';
  private readonly retired = new Set<string>();

  constructor(private readonly pending: ReadonlySet<string>, private readonly checkPrompt = false) {}

  private endString() {
    let token = this.token;
    if (token.includes('\\')) {
      if (this.overflow) {
        for (let start = token.indexOf('\\'); start >= 0;) {
          const end = start + (token[start + 1] === 'u' ? 6 : 2);
          if (end > token.length) { token = token.slice(0, start); break; }
          start = token.indexOf('\\', end);
        }
      }
      try { token = JSON.parse('"' + token + '"') as string; } catch { token = ''; }
    }
    const exact = this.overflow ? '' : token;
    if (!this.value) this.key = exact;
    else if (this.depth === 1 && this.key === 'type') this.user = exact === 'user';
    else if (this.depth === 2 && this.path[2] === 'message' && this.key === 'content') this.prefix = token;
    else if (this.depth === 4 && this.path[2] === 'message' && this.path[3] === 'content') {
      if (this.key === 'type') this.blockType = exact;
      if (this.key === 'text') this.blockText = token;
      if (this.key === 'tool_use_id') this.id = exact;
    }
  }

  feed(text: string): void {
    if (!this.pending.size && !this.checkPrompt) return;
    const delimiters = /["\\]/g;
    for (let at = 0; at < text.length; at++) {
      const ch = text[at]!;
      if (this.quoted) {
        if (ch === '"' && !this.escaped) {
          this.quoted = false;
          this.endString();
        } else {
          let end = at + 1;
          if (!this.escaped && ch !== '\\') {
            delimiters.lastIndex = at;
            end = delimiters.exec(text)?.index ?? text.length;
          }
          const kept = Math.min(end, at + this.limit - this.token.length);
          this.token += text.slice(at, kept);
          if (kept < end) this.overflow = true;
          this.escaped = ch === '\\' && !this.escaped;
          at = end - 1;
        }
      } else if (ch === '"') {
        this.token = '';
        this.limit = this.value && this.key === 'tool_use_id' ? 6 * 16384 : PREFIX_CHARS;
        this.overflow = false;
        this.quoted = true;
        this.escaped = false;
      } else if (ch === ':') this.value = true;
      else if (ch === ',') this.value = false;
      else if (ch === 't' && this.depth === 1 && this.value && this.key === 'isMeta') this.meta = true;
      else if (ch === '{' || ch === '[') {
        this.depth++;
        if (this.depth <= 4) this.path[this.depth] = this.key;
        if (this.depth === 4) { this.id = ''; this.blockType = ''; this.blockText = ''; }
        this.key = '';
        this.value = false;
      } else if (ch === '}' || ch === ']') {
        if (this.depth === 4 && this.blockType === 'tool_result') {
          this.hasResult = true;
          if (this.pending.has(this.id)) this.retired.add(this.id);
        }
        if (this.depth === 4 && this.blockType === 'text' && this.prefix.length < PREFIX_CHARS) {
          this.prefix = (this.prefix + (this.prefix ? '\n' : '') + this.blockText).slice(0, PREFIX_CHARS);
        }
        this.depth--;
      }
    }
  }

  ids(): string[] { return this.user ? [...this.retired] : []; }

  promptPrefix(): string | undefined {
    return this.user && !this.meta && !this.hasResult && this.prefix ? this.prefix : undefined;
  }
}

