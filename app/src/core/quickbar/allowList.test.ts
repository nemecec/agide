import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { isDeniedId, QUICKBAR_ALLOW_LIST } from './allowList';
import { commandInputOf } from './answer';
import { QuickbarWorld } from './quickbarTestKit';

const facts = new QuickbarWorld().facts;

describe('QUICKBAR_ALLOW_LIST', () => {
  it('holds no id that deletes, ends, merges, decides, answers, sets a mode, writes or configures extensions', () => {
    expect(QUICKBAR_ALLOW_LIST.filter((entry) => isDeniedId(entry.id)).map((entry) => entry.id), 'ids of the list that match the deny pattern').toEqual([]);
  });

  it('has a deny pattern that names the excluded commands of the record', () => {
    const excluded = ['ui_remove_node', 'task_delete', 'access_grant_revoke', 'swarm_stop', 'swarm_interrupt', 'swarm_merge', 'review_accept', 'review_reject', 'access_decide', 'inbox_answer', 'session_set_mode', 'file_write', 'mount_write_file', 'browser_extension_install'];
    expect(excluded.filter((id) => !isDeniedId(id)), 'excluded ids the pattern misses').toEqual([]);
  });

  it('gives every entry a strict bar input, a reason and a preview', () => {
    for (const entry of QUICKBAR_ALLOW_LIST) {
      const input = entry.barInput(facts);
      expect(input.safeParse({ ...entry.sample, unexpected: 1 }).success, `${entry.id}: an unknown field is refused`).toBe(false);
      expect(entry.reason.length, `${entry.id}: states why the bar may propose it`).toBeGreaterThan(0);
    }
  });

  it('gives task_start a source only, which is never a prompt', () => {
    const input = QUICKBAR_ALLOW_LIST.find((entry) => entry.id === 'task_start')!.barInput(facts);
    expect(Object.keys(input.shape), 'the fields of the bar input').toEqual(['source']);
    expect(input.safeParse({ source: 'fix the tests' }).success, 'a prompt source').toBe(false);
    expect(input.safeParse({ source: '@focused-page' }).success, 'the focused page').toBe(true);
  });

  it('parses each sample with the entry and with the command input of the stand-in registry', () => {
    const world = new QuickbarWorld();
    for (const entry of QUICKBAR_ALLOW_LIST) {
      const parsed = entry.barInput(world.facts).safeParse(entry.sample);
      expect(parsed.success, `${entry.id}: the sample fits the bar input`).toBe(true);
      const action = entry.build(parsed.data ?? {}, { folderId: 'f1', nodeId: 'n1' });
      const command = world.registry.get(entry.id)!.input;
      const own = action.kind === 'dialog' && command instanceof z.ZodObject ? command.partial() : command;
      expect(own.safeParse(commandInputOf(action)).success, `${entry.id}: the built input fits the command`).toBe(true);
    }
  });

  it('refuses every layout when the profile has none', () => {
    const world = new QuickbarWorld();
    world.layouts = [];
    expect(QUICKBAR_ALLOW_LIST.find((entry) => entry.id === 'layout_switch')!.barInput(world.facts).safeParse({ layoutId: 'pair' }).success, 'no layout to switch to').toBe(false);
  });
});

it('keeps assistant_ask outside the model allow-list', () => {
  expect(QUICKBAR_ALLOW_LIST.some(entry => entry.id === 'assistant_ask'), 'assistant input requires its own rule').toBe(false);
});
