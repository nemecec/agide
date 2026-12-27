import { CHOICE_TYPES, DEFAULT_SENSITIVE_NAMES, PASSWORD_NAMES, SENSITIVE_AUTOCOMPLETE, WHOLE_WORD_NAMES, WORD_BREAKS } from './redaction';

const FIELD_SELECTOR = 'input, textarea, [contenteditable], [role="textbox"]';
const MAX_NESTING = 256;

/**
 * Statements of a page script that collect, in the set `found`, the current non-empty values of the sensitive fields
 * of the document: inputs, text areas, contenteditable regions and role textbox elements, in open shadow roots and in
 * frames the script can read (same origin) as well as in the main document. The rule for a sensitive field is
 * `isSensitiveField` without the accessibility flag, the whole-word names and the types of buttons and choices included. An
 * editable region or role textbox element counts with its `textContent` and its `innerText`, which differ when the text spans several lines.
 * With `skipHidden`, an `input` of type `hidden` is left out unless its name holds one of `PASSWORD_NAMES` as a whole
 * word. The names go in as data.
 */
function scanStatements(names: readonly string[], skipHidden = false): string {
  const hints = JSON.stringify(names.map((name) => name.toLowerCase()).filter((name) => name !== ''));
  const wholeWords = JSON.stringify(WHOLE_WORD_NAMES);
  const tokens = JSON.stringify([...SENSITIVE_AUTOCOMPLETE]);
  return `
  const names = ${hints};
  const wholeWords = ${wholeWords};
  const tokens = ${tokens};
  const found = new Set();
  const seen = new Set();
  const raw = (el, name) => el.getAttribute(name) || '';
  const attr = (el, name) => raw(el, name).toLowerCase();
  const words = (text) => text.replace(new RegExp(${JSON.stringify(WORD_BREAKS.source)}, 'gu'), ' ').toLowerCase().split(/[^\\p{L}\\p{Nd}]+/u).filter((word) => word !== '');
  const skipHidden = ${skipHidden};
  const passwordNames = ${JSON.stringify(PASSWORD_NAMES)};
  const choiceTypes = ${JSON.stringify(CHOICE_TYPES)};
  const sensitive = (el) => {
    if (skipHidden && el.localName === 'input' && (el.type || '').toLowerCase() === 'hidden' && !words(raw(el, 'name')).some((word) => passwordNames.includes(word))) return false;
    if (el.localName === 'input' && (el.type || '').toLowerCase() === 'password') return true;
    if (el.localName === 'input' && choiceTypes.includes((el.type || '').toLowerCase())) return false;
    if (attr(el, 'autocomplete').split(/\\s+/).some((token) => tokens.includes(token))) return true;
    const label = attr(el, 'name') + ' ' + attr(el, 'id');
    const own = new Set([...words(raw(el, 'name')), ...words(raw(el, 'id'))]);
    return names.some((name) => (wholeWords.includes(name) ? own.has(name) : label.includes(name)));
  };
  const editable = (el) => el.hasAttribute('contenteditable') && attr(el, 'contenteditable') !== 'false';
  const valuesOf = (el) => {
    if (el.localName === 'input' || el.localName === 'textarea') return [el.value];
    return editable(el) || attr(el, 'role') === 'textbox' ? [el.textContent, el.innerText] : [];
  };
  const scan = (root, depth) => {
    if (!root || seen.has(root) || depth > ${MAX_NESTING}) return;
    seen.add(root);
    for (const el of root.querySelectorAll('${FIELD_SELECTOR}')) {
      if (!sensitive(el)) continue;
      for (const value of valuesOf(el)) if (value && typeof value === 'string') found.add(value);
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) scan(el.shadowRoot, depth + 1);
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          scan(el.contentDocument, depth + 1);
        } catch (error) {}
      }
    }
  };
  scan(document, 0);`;
}

/** The source of a page script that returns the values of the sensitive fields as a JSON array of strings. */
export function secretValuesScript(names: readonly string[] = DEFAULT_SENSITIVE_NAMES): string {
  return `(() => {${scanStatements(names)}
  return JSON.stringify([...found]);
})()`;
}

/**
 * The source of a page script that returns `true` when a sensitive field holds a non-empty value and `false` otherwise.
 * It returns no value of a field, so nothing of what the user typed leaves the page through it. Hidden inputs do not
 * count, unless their name is a password name: the user does not see them, an extension does not fill them, and pages
 * keep form tokens in them.
 */
export function sensitiveValueScript(names: readonly string[] = DEFAULT_SENSITIVE_NAMES): string {
  return `(() => {${scanStatements(names, true)}
  return found.size > 0;
})()`;
}
