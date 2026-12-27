export const TERMINAL_MAX_COLS = 512;
export const TERMINAL_MAX_ROWS = 4096;
export const TERMINAL_SEQUENCE_MAX = 256;
export const TERMINAL_REPEAT_MAX = 65_536;

export function terminalSize(cols: number, rows: number): { cols: number; rows: number } {
  return { cols: Math.min(cols, TERMINAL_MAX_COLS), rows: Math.min(rows, TERMINAL_MAX_ROWS) };
}

/** Filters before storage so live views, replay and the inbox use the same stream. */
export class TerminalOutputFilter {
  private state: 'ground' | 'escape' | 'escapeIntermediate' | 'csi' | 'oversized' | 'string' | 'osc' = 'ground';
  private pending = '';
  // xterm holds a trailing high surrogate and skips BOM except after an unpaired high surrogate.
  private highSurrogate = '';

  write(data: string): string {
    const output: string[] = [];
    data = this.highSurrogate + data;
    this.highSurrogate = '';
    let literalSurrogateFollower = false;
    for (let i = 0; i < data.length; i++) {
      let char = data[i]!;
      const code = data.charCodeAt(i);
      const literal = literalSurrogateFollower;
      literalSurrogateFollower = false;
      if (!literal && code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 === data.length) {
          this.highSurrogate = char;
          break;
        }
        const second = data.charCodeAt(i + 1);
        if (second >= 0xdc00 && second <= 0xdfff) char += data[++i];
        else literalSurrogateFollower = true;
      }
      if (code === 0xfeff && !literal) continue;
      if (code === 0x1b || code === 0x9b) {
        output.push(this.pending);
        this.pending = char;
        this.state = code === 0x1b ? 'escape' : 'csi';
      } else if (code === 0x18 || code === 0x1a || code === 0x9c || (code >= 0x80 && code <= 0x9f)) {
        output.push(this.pending, char);
        this.pending = '';
        this.state = code === 0x9d ? 'osc' : [0x90, 0x98, 0x9e, 0x9f].includes(code) ? 'string' : 'ground';
      } else if (this.state === 'osc' || this.state === 'string') {
        output.push(char);
        if (this.state === 'osc' && code === 7) this.state = 'ground';
      } else if (this.state === 'escape' || this.state === 'escapeIntermediate') {
        this.pending += char;
        if (code >= 0x20 && code !== 0x7f) {
          if (this.state === 'escape' && char === '[') this.state = 'csi';
          else if (code <= 0x2f) this.state = 'escapeIntermediate';
          else {
            const introducer = this.state === 'escape';
            this.state = introducer && char === ']' ? 'osc' : introducer && 'PX^_'.includes(char) ? 'string' : 'ground';
            output.push(this.pending);
            this.pending = '';
          }
        }
      } else if (this.state === 'csi') {
        this.pending += char;
        if (code >= 0x40 && code <= 0x7e) {
          output.push(this.bound(this.pending));
          this.pending = '';
          this.state = 'ground';
        } else if (code > 0x7f) {
          output.push(this.pending);
          this.pending = '';
          this.state = 'ground';
        }
      } else if (this.state === 'oversized') {
        if (code < 0x20) output.push(char);
        else if ((code >= 0x40 && code <= 0x7e) || code > 0x7f) this.state = 'ground';
      } else output.push(char);
      if (this.pending.length >= TERMINAL_SEQUENCE_MAX) {
        // Cancel an oversized sequence before any eventual final byte can dispatch it; its other parameters are no text.
        output.push(this.pending, '\x18');
        this.pending = '';
        this.state = this.state === 'csi' ? 'oversized' : 'ground';
      }
    }
    return output.join('');
  }

  end(): string {
    const rest = this.pending + this.highSurrogate + (this.state === 'ground' && !this.highSurrogate ? '' : '\x18');
    this.highSurrogate = '';
    this.pending = '';
    this.state = 'ground';
    return rest;
  }

  private bound(sequence: string): string {
    const final = sequence.at(-1)!;
    const limit = final === 'b' ? TERMINAL_REPEAT_MAX : 'IZ'.includes(final) ? TERMINAL_MAX_COLS : 'LMST'.includes(final) ? TERMINAL_MAX_ROWS : undefined;
    if (limit === undefined) return sequence;
    const start = sequence[0] === '\x9b' ? 1 : sequence.indexOf('[') + 1;
    const body = sequence.slice(start, -1);
    const parameters = body.replace(/[\x00-\x1f\x7f]/g, '');
    if (!/^[\d;:]*$/.test(parameters)) return sequence;
    const count = Number(parameters.split(/[;:]/, 1)[0]);
    if (count <= limit) return sequence;
    let replaced = false;
    let first = true;
    let bounded = '';
    for (const char of body) {
      if (char === ';' || char === ':') first = false;
      if (first && char >= '0' && char <= '9') {
        if (!replaced) bounded += String(limit);
        replaced = true;
      } else bounded += char;
    }
    return sequence.slice(0, start) + bounded + final;
  }
}
