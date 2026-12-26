import { describe, expect, it } from 'vitest';
import { AGENT_TEXT_MAX, AGENT_TEXT_PREFIX, agentLine, agentTargetRefusal, agentTextRefusal, typingRefusal } from './agentText';
import type { SessionStatus } from './types';

const target = (status: SessionStatus = 'idle') => ({ id: 'target', status });
const clear = { dialogOpen: false, subagentRunning: false };
const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
const around = (code: number) => `a${String.fromCodePoint(code)}b`;

describe('agentTextRefusal', () => {
  it('lets an agent type plain text with any letters, digits, symbols, spaces, emoji and the joiners of scripts and emoji', () => {
    const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467].map((code) => String.fromCodePoint(code)).join('');
    const persian = `mi${String.fromCodePoint(0x200c)}khaham`;
    expect(agentTextRefusal('Run the tests, then report: 1 + 1 = 2 (ok?) "quoted" é ü 日本 🙂', 'pty'), 'plain text').toBeUndefined();
    expect(agentTextRefusal(family, 'pty'), 'an emoji sequence joined by U+200D').toBeUndefined();
    expect(agentTextRefusal(persian, 'pty'), 'a word with the non-joiner U+200C').toBeUndefined();
  });

  it('refuses every C0 control, DEL and every C1 control', () => {
    const codes = [...Array.from({ length: 0x20 }, (_, code) => code), ...Array.from({ length: 0x21 }, (_, index) => 0x7f + index)];
    for (const code of codes) expect(agentTextRefusal(around(code), 'pty'), `${hex(code)} is refused`).toMatch(/control/);
  });

  it('refuses the Unicode format characters: bidirectional controls, invisible marks, the byte order mark and the tag characters', () => {
    const bidi = [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
    const invisible = [0x00ad, 0x200b, 0x2060, 0x2061, 0x2064, 0x206a, 0x206f, 0xfeff];
    const tags = [0xe0000, 0xe0001, 0xe0002, 0xe001f, 0xe0020, 0xe0041, 0xe007e, 0xe007f];
    for (const code of [...bidi, ...invisible, ...tags]) expect(agentTextRefusal(around(code), 'pty'), `${hex(code)} is refused`).toMatch(/format/);
  });

  it('treats U+180E as the engine classifies it: a format character since Unicode 6.3', () => {
    expect(/\p{Cf}/u.test(String.fromCodePoint(0x180e)), 'the engine puts the Mongolian vowel separator in Cf').toBe(true);
    expect(agentTextRefusal(around(0x180e), 'pty'), 'so it is refused').toMatch(/format/);
  });

  it('refuses the line and paragraph separators and a lone surrogate', () => {
    for (const code of [0x2028, 0x2029]) expect(agentTextRefusal(around(code), 'pty'), `${hex(code)} is refused`).toMatch(/separator/);
    expect(agentTextRefusal(`a${String.fromCharCode(0xd83d)}b`, 'pty'), 'a lone high surrogate').toMatch(/separator/);
    expect(agentTextRefusal(`a${String.fromCharCode(0xde42)}b`, 'pty'), 'a lone low surrogate').toMatch(/separator/);
  });

  it('keeps the characters next to the refused ranges', () => {
    for (const code of [0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200a, 0x2027, 0x202f, 0x205f, 0x2070, 0xfefe, 0xff00, 0xe0080]) {
      expect(agentTextRefusal(around(code), 'pty'), `${hex(code)} is typed`).toBeUndefined();
    }
  });

  it('lets a stream-json session take a newline, which presses no key in its JSON user message, and nothing else of the refused set', () => {
    expect(agentTextRefusal('first\nsecond', 'stream-json'), 'a newline to a stream-json session').toBeUndefined();
    expect(agentTextRefusal('first\nsecond', 'pty'), 'a newline to a terminal').toMatch(/control/);
    for (const code of [0x0d, 0x1b, 0x09, 0x2028, 0x202e]) expect(agentTextRefusal(around(code), 'stream-json'), `${hex(code)} to a stream-json session`).toBeDefined();
  });
});

describe('agentTargetRefusal', () => {
  it('lets an agent type only into another session that is idle and holds no permission request', () => {
    expect(agentTargetRefusal('caller', target('idle'), clear), 'an idle session').toBeUndefined();
  });

  it('refuses a session that is busy, starting, waiting or exited', () => {
    const reasons: [SessionStatus, RegExp][] = [
      ['busy', /working on a turn/],
      ['starting', /starting/],
      ['waiting', /permission request/],
      ['exited', /not running/],
    ];
    for (const [status, reason] of reasons) expect(agentTargetRefusal('caller', target(status), clear), `a ${status} session`).toMatch(reason);
  });

  it('refuses an idle session while a permission request of it waits for the user', () => {
    expect(agentTargetRefusal('caller', target('idle'), { ...clear, dialogOpen: true }), 'an open request').toMatch(/permission request/);
  });

  it('refuses an idle session while a subagent of it runs, whose permission dialog can show while the session reads idle', () => {
    expect(agentTargetRefusal('caller', target('idle'), { ...clear, subagentRunning: true }), 'a running subagent').toMatch(/subagent of the session/);
  });

  it('refuses the caller\'s own session', () => {
    expect(agentTargetRefusal('target', target('idle'), clear), 'the own session').toMatch(/own session/);
  });
});

describe('agentLine', () => {
  it('types the agent text behind the fixed prefix, so a slash command, the shell prefix or the memory prefix is plain prompt text', () => {
    expect(AGENT_TEXT_PREFIX, 'the prefix names the sender').toBe('Message from another agent session (not the user): ');
    for (const text of ['/permissions', '/exit', '!rm -rf build', '# remember this', 'plain']) {
      expect(agentLine(text), `the line of ${text}`).toBe(`${AGENT_TEXT_PREFIX}${text}`);
    }
  });

  it('allows the agent text as long as swarm_send allows a message', () => {
    expect(AGENT_TEXT_MAX, 'the limit of swarm_send').toBe(8000);
  });
});


it('checks the target prompt, dialog and subagent without refusing its own session', () => {
  const clear = { dialogOpen: false, subagentRunning: false };
  expect(typingRefusal({ status: 'idle' }, clear), 'idle prompt').toBeUndefined();
  for (const status of ['busy', 'starting', 'waiting', 'exited'] as const) expect(typingRefusal({ status }, clear), `${status} reason`).toEqual(expect.any(String));
  expect(typingRefusal({ status: 'idle' }, { ...clear, dialogOpen: true }), 'open dialog reason').toContain('permission request');
  expect(typingRefusal({ status: 'idle' }, { ...clear, subagentRunning: true }), 'running subagent reason').toContain('subagent');
  expect(agentTargetRefusal('same', { id: 'same', status: 'busy' }, { dialogOpen: true, subagentRunning: true }), 'own session refused first').toContain('own session');
});
