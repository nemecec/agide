const ROOT_ID = 'agide-overlays';

/** The one element at the end of `body` that every Radix portal renders into, so no pane stacking context traps an overlay. An overlay can show data of every folder, so an agent's window capture leaves all of them out. */
export function overlayRoot(): HTMLElement {
  const existing = document.getElementById(ROOT_ID);
  if (existing) return existing;
  const root = document.createElement('div');
  root.id = ROOT_ID;
  root.setAttribute('data-capture-float', '');
  document.body.append(root);
  return root;
}
