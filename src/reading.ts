// Turns a rendered "a. a. a." paragraph into <ol type="a">, moving the rendered
// inline nodes so links, emphasis, tags and embeds survive.

const MARKER_RE = /^\s*a\. /;

/** Splits a paragraph's nodes at <br> and at newlines in its top-level text. */
function splitLines(p: HTMLElement): Node[][] {
  const lines: Node[][] = [[]];
  for (const node of Array.from(p.childNodes)) {
    if (node.nodeName === 'BR') {
      lines.push([]);
    } else if (node.nodeType === 3) {
      (node.textContent ?? '').split('\n').forEach((part, i) => {
        if (i > 0) lines.push([]);
        lines[lines.length - 1].push(p.ownerDocument.createTextNode(part));
      });
    } else {
      lines[lines.length - 1].push(node);
    }
  }
  return lines.filter(nodes => nodes.some(n => n.nodeType !== 3 || (n.textContent ?? '').trim() !== ''));
}

/** Returns false, leaving `el` untouched, unless every rendered line is an item. */
export function renderAlphaList(el: HTMLElement, expectedItems: number): boolean {
  const p = el.matches('p') ? el : el.querySelector<HTMLElement>(':scope > p');
  if (!p) return false;

  const lines = splitLines(p);
  if (lines.length !== expectedItems) return false;

  const firstTexts = lines.map(nodes => nodes.find(n => (n.textContent ?? '').trim() !== ''));
  if (!firstTexts.every(n => n?.nodeType === 3 && MARKER_RE.test(n.textContent ?? ''))) return false;

  const ol = createEl('ol', { attr: { type: 'a' } });
  lines.forEach((nodes, i) => {
    const text = firstTexts[i]!;
    text.textContent = (text.textContent ?? '').replace(MARKER_RE, '');
    ol.createEl('li').append(...nodes);
  });
  p.replaceWith(ol);
  return true;
}
