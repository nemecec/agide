import { DEFAULT_SENSITIVE_NAMES, SENSITIVE_AUTOCOMPLETE } from './redaction';

const FIELD_SELECTOR = 'input, textarea, [contenteditable], [role="textbox"]';
const MAX_NESTING = 256;

/**
 * The source of a page script that returns, as a JSON array of strings, the current values of the sensitive
 * fields of the document: inputs, text areas, contenteditable regions and role textbox elements, in open shadow
 * roots and in frames the script can read (same origin) as well as in the main document. The rule for a
 * sensitive field is `isSensitiveField` without the accessibility flag. An editable region or role textbox
 * element counts with its `textContent` and its `innerText`, which differ when the text spans several lines.
 * The names go in as data.
 */
export function secretValuesScript(names: readonly string[] = DEFAULT_SENSITIVE_NAMES): string {
  const hints = JSON.stringify(names.map((name) => name.toLowerCase()).filter((name) => name !== ''));
  const tokens = JSON.stringify([...SENSITIVE_AUTOCOMPLETE]);
  return `(() => {
  const names = ${hints};
  const tokens = ${tokens};
  const found = new Set();
  const seen = new Set();
  const attr = (el, name) => (el.getAttribute(name) || '').toLowerCase();
  const sensitive = (el) => {
    if (el.localName === 'input' && (el.type || '').toLowerCase() === 'password') return true;
    if (attr(el, 'autocomplete').split(/\\s+/).some((token) => tokens.includes(token))) return true;
    const label = attr(el, 'name') + ' ' + attr(el, 'id');
    return names.some((name) => label.includes(name));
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
  scan(document, 0);
  return JSON.stringify([...found]);
})()`;
}
