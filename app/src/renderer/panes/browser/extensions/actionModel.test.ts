import { describe, expect, it } from 'vitest';
import type { BrowserActionState } from '../extensionActionsApi';
import { buttonsOf, iconUrl } from './actionModel';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const loaded = [{ id: ID, title: 'Vault' }];
const input = { service: 'github', contentsId: 7, loaded } as const;

const state = (actions: BrowserActionState['actions']): BrowserActionState => ({ activeTabId: 7, actions });

describe('the icon address', () => {
  it('names the extension, the tab and the partition of the service, and the time of the last icon change', () => {
    expect(iconUrl(ID, 'github', 7, undefined), 'without a change time').toBe(`crx://extension-icon/${ID}/32/2?tabId=7&partition=persist%3Agithub`);
    expect(iconUrl(ID, 'web', 12, 99), 'with a change time').toBe(`crx://extension-icon/${ID}/32/2?tabId=12&partition=persist%3Aweb&t=99`);
  });
});

describe('the buttons of a tab', () => {
  it('has one button per loaded extension that the library reports, in the host order and with the icon of the tab', () => {
    const buttons = buttonsOf(state([{ id: OTHER, tabs: {}, title: 'Other' }, { id: ID, tabs: {}, title: 'Vault action' }]), { ...input, loaded: [{ id: OTHER, title: 'Other' }, { id: ID, title: 'Vault' }] });
    expect(buttons.map((button) => button.extensionId), 'order of the host').toEqual([OTHER, ID]);
    expect(buttons[1], 'the button of the second').toMatchObject({ title: 'Vault action', hasPopup: false, iconUrl: iconUrl(ID, 'github', 7, undefined) });
  });

  it('draws no button for an action of an extension that is not loaded in the service, or for an id that is not an extension id', () => {
    expect(buttonsOf(state([{ id: OTHER, tabs: {}, title: 'Other' }]), input), 'not in the loaded list').toEqual([]);
    expect(buttonsOf(state([{ id: 'x/../y', tabs: {}, title: 'Bad' }]), { ...input, loaded: [{ id: 'x/../y', title: 'Bad' }] }), 'not an id').toEqual([]);
    expect(buttonsOf(undefined, input), 'no state yet').toEqual([]);
    expect(buttonsOf(state([]), input), 'no action for a loaded extension').toEqual([]);
  });

  it('prefers the values set for the tab over those of the action', () => {
    const own = { title: 'Tab title', text: '3', popup: 'popup.html' };
    const buttons = buttonsOf(state([{ id: ID, title: 'Action title', text: '9', popup: '', tabs: { '7': own, '8': { title: 'Another tab' } } }]), input);
    expect(buttons[0], 'the tab values').toMatchObject({ title: 'Tab title', badge: '3', hasPopup: true });
    expect(buttonsOf(state([{ id: ID, title: 'Action title', text: '9', popup: 'p.html', tabs: { '8': { title: 'Another tab' } } }]), input)[0], 'the action values when the tab sets none').toMatchObject({ title: 'Action title', badge: '9', hasPopup: true });
  });

  it('has a popup only when the popup path is not empty', () => {
    expect(buttonsOf(state([{ id: ID, title: 'T', popup: '', tabs: {} }]), input)[0]?.hasPopup, 'empty path').toBe(false);
    expect(buttonsOf(state([{ id: ID, title: 'T', tabs: {} }]), input)[0]?.hasPopup, 'no path').toBe(false);
    expect(buttonsOf(state([{ id: ID, title: 'T', popup: 'popup.html', tabs: { '7': { popup: '' } } }]), input)[0]?.hasPopup, 'the tab removes the popup').toBe(false);
  });

  it('names the button by the title of the action, else by the name the host reports, else by a plain word', () => {
    expect(buttonsOf(state([{ id: ID, tabs: {} }]), input)[0]?.title, 'the host name').toBe('Vault');
    expect(buttonsOf(state([{ id: ID, tabs: {}, title: '   ' }]), input)[0]?.title, 'a blank title').toBe('Vault');
    expect(buttonsOf(state([{ id: ID, tabs: {} }]), { ...input, loaded: [{ id: ID, title: '\u0000' }] })[0]?.title, 'nothing usable').toBe('Extension');
  });

  it('cuts the title at 80 characters and the badge at 8, and strips control characters from both', () => {
    const [button] = buttonsOf(state([{ id: ID, title: `${'t'.repeat(90)}\u0007`, text: '1234567890', tabs: {} }]), input);
    expect(button?.title, 'title length').toHaveLength(80);
    expect(button?.badge, 'badge length').toBe('12345678');
    expect(buttonsOf(state([{ id: ID, title: 'T', text: '  ', tabs: {} }]), input)[0]?.badge, 'a blank badge is none').toBeUndefined();
  });

  it('adds the time of the last icon change to the icon address, the tab\'s time first', () => {
    expect(buttonsOf(state([{ id: ID, title: 'T', iconModified: 5, tabs: {} }]), input)[0]?.iconUrl, 'change time of the action').toBe(iconUrl(ID, 'github', 7, 5));
    expect(buttonsOf(state([{ id: ID, title: 'T', iconModified: 5, tabs: { '7': { iconModified: 6 } } }]), input)[0]?.iconUrl, 'change time of the tab').toBe(iconUrl(ID, 'github', 7, 6));
  });
});
