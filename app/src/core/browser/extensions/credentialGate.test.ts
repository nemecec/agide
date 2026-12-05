import { describe, expect, it } from 'vitest';
import { BROWSER_TOOL_INPUTS, COMPUTER_ACTIONS } from '../toolSchemas';
import { CREDENTIAL_MESSAGES, GATE_TABLE, gateFor, type CredentialFacts, type GatedTool } from './credentialGate';

const clear: CredentialFacts = { sensitiveValue: false, extensionFrames: 0 };
const credential: CredentialFacts = { sensitiveValue: true, extensionFrames: 0 };
const framed: CredentialFacts = { sensitiveValue: false, extensionFrames: 1 };
const both: CredentialFacts = { sensitiveValue: true, extensionFrames: 2 };

const pass = { verdict: 'pass' } as const;
const refuseCredential = { verdict: 'refuse', message: CREDENTIAL_MESSAGES.credential } as const;
const refuseFrame = { verdict: 'refuse', message: CREDENTIAL_MESSAGES.frame } as const;

describe('gateFor: tools that always pass', () => {
  const open: GatedTool[] = ['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'navigate', 'read_network_requests', 'surface_highlight', 'browser_open_in_chrome', 'read_page', 'find', 'browser_batch', 'resize_window'];
  it('passes in every state', () => {
    for (const tool of open) {
      for (const [name, facts] of [['clear', clear], ['credential', credential], ['frame', framed], ['both', both]] as const) {
        expect(gateFor({ tool }, facts), `${tool} with ${name}`).toEqual(pass);
      }
    }
  });
});

describe('gateFor: tools that read the page', () => {
  const reading: GatedTool[] = ['get_page_text', 'javascript_tool', 'read_console_messages', 'gif_creator', 'window_capture'];
  it('passes while nothing is on the page and refuses while a credential or an extension frame is', () => {
    for (const tool of reading) {
      expect(gateFor({ tool }, clear), `${tool} with nothing`).toEqual(pass);
      expect(gateFor({ tool }, credential), `${tool} with a credential`).toEqual(refuseCredential);
      expect(gateFor({ tool }, framed), `${tool} with an extension frame`).toEqual(refuseFrame);
    }
  });

  it('screenshots, zoom and the text and screenshot kinds of surfaces_observe follow the same rule', () => {
    expect(gateFor({ tool: 'computer', action: 'screenshot' }, credential), 'a screenshot').toEqual(refuseCredential);
    expect(gateFor({ tool: 'computer', action: 'zoom' }, framed), 'a zoom').toEqual(refuseFrame);
    expect(gateFor({ tool: 'computer', action: 'zoom' }, credential), 'a zoom with a credential is refused, not asked').toEqual(refuseCredential);
    expect(gateFor({ tool: 'computer', action: 'screenshot' }, clear), 'a screenshot with nothing on the page').toEqual(pass);
    for (const kind of ['text', 'screenshot'] as const) {
      expect(gateFor({ tool: 'surfaces_observe', kind }, credential), `observe ${kind} with a credential`).toEqual(refuseCredential);
      expect(gateFor({ tool: 'surfaces_observe', kind }, framed), `observe ${kind} with a frame`).toEqual(refuseFrame);
      expect(gateFor({ tool: 'surfaces_observe', kind }, clear), `observe ${kind} with nothing`).toEqual(pass);
    }
    for (const kind of ['summary', 'tree'] as const) {
      expect(gateFor({ tool: 'surfaces_observe', kind }, both), `observe ${kind} with both facts`).toEqual(pass);
    }
  });

  it('uses the frame message when both facts hold, so the user is told to close the frame', () => {
    expect(gateFor({ tool: 'get_page_text' }, both), 'both facts on a read').toEqual(refuseFrame);
  });
});

describe('gateFor: acting calls', () => {
  const acting: { tool: GatedTool; action?: string }[] = [
    { tool: 'computer', action: 'left_click' },
    { tool: 'computer', action: 'right_click' },
    { tool: 'computer', action: 'double_click' },
    { tool: 'computer', action: 'triple_click' },
    { tool: 'computer', action: 'type' },
    { tool: 'computer', action: 'key' },
    { tool: 'computer', action: 'left_click_drag' },
    { tool: 'form_input' },
    { tool: 'file_upload' },
    { tool: 'upload_image' },
  ];
  it('passes with nothing on the page, asks while a credential is there and refuses while a frame is shown', () => {
    for (const call of acting) {
      const label = `${call.tool} ${call.action ?? ''}`.trim();
      expect(gateFor(call, clear), `${label} with nothing`).toEqual(pass);
      expect(gateFor(call, credential), `${label} with a credential`).toEqual({ verdict: 'ask' });
      expect(gateFor(call, framed), `${label} with a frame`).toEqual(refuseFrame);
      expect(gateFor(call, both), `${label} with both`).toEqual(refuseFrame);
    }
  });

  it('lets hover, scroll, scroll_to and wait pass in every state', () => {
    for (const action of ['hover', 'scroll', 'scroll_to', 'wait']) {
      expect(gateFor({ tool: 'computer', action }, both), `computer ${action}`).toEqual(pass);
    }
  });

  it('treats a computer call without an action, or with an unknown one, as an acting call', () => {
    expect(gateFor({ tool: 'computer' }, credential), 'no action').toEqual({ verdict: 'ask' });
    expect(gateFor({ tool: 'computer', action: 'teleport' }, framed), 'an unknown action').toEqual(refuseFrame);
  });
});

describe('gateFor: the table covers every tool', () => {
  it('has a class for every hosted browser tool, so a new tool cannot skip the gate', () => {
    for (const tool of Object.keys(BROWSER_TOOL_INPUTS)) expect(Object.keys(GATE_TABLE), `${tool} has a gate class`).toContain(tool);
    expect(Object.keys(GATE_TABLE), 'the tools that are not hosted browser tools').toEqual(expect.arrayContaining(['surfaces_observe', 'window_capture', 'surface_highlight', 'browser_open_in_chrome']));
  });

  it('classifies every computer action', () => {
    for (const action of COMPUTER_ACTIONS) {
      const verdict = gateFor({ tool: 'computer', action }, both).verdict;
      expect(['pass', 'refuse'], `computer ${action} with both facts is a pass or a refusal, never a question`).toContain(verdict);
    }
  });

  it('refuses a tool the table does not know while a credential or a frame is there', () => {
    const unknown = { tool: 'brand_new_tool' as GatedTool };
    expect(gateFor(unknown, clear), 'an unknown tool with nothing').toEqual(pass);
    expect(gateFor(unknown, credential), 'an unknown tool with a credential').toEqual(refuseCredential);
    expect(gateFor(unknown, framed), 'an unknown tool with a frame').toEqual(refuseFrame);
  });
});

describe('CREDENTIAL_MESSAGES', () => {
  it('tells the agent what happened and what the user does', () => {
    expect(CREDENTIAL_MESSAGES.credential, 'the credential message').toBe(
      'This tab holds a password or another sensitive value. Agents cannot read its text, run scripts or take screenshots until the form is sent or cleared; ask the user.',
    );
    expect(CREDENTIAL_MESSAGES.frame, 'the frame message').toBe(
      "An extension's window is open in this tab, such as a password manager's menu or bar. Agents cannot read or act in this tab until the user closes it.",
    );
  });
});
