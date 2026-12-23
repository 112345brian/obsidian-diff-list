// Pure list logic: no Obsidian or CodeMirror imports, so it can be tested directly.

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;

/** 0-based indexes of lines inside YAML frontmatter or a fenced code block. */
export function verbatimLines(lines: readonly string[]): Set<number> {
  const found = new Set<number>();
  let start = 0;
  if (lines[0]?.trimEnd() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) {
      for (let i = 0; i <= end; i++) found.add(i);
      start = end + 1;
    }
  }

  let fence: string | null = null;
  for (let i = start; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i] ?? '');
    if (fence) {
      found.add(i);
      if (m && (m[1] ?? '').startsWith(fence) && (m[2] ?? '').trim() === '') fence = null;
    } else if (m && !((m[1] ?? '').startsWith('`') && (m[2] ?? '').includes('`'))) {
      found.add(i);
      fence = m[1] ?? null;
    }
  }
  return found;
}

export interface ListItem {
  /** 0-based line index. */
  line: number;
  /** 0-based position within its list. */
  counter: number;
  /** The regex match of this item and of its list's first item. */
  match: RegExpExecArray;
  first: RegExpExecArray;
}

/**
 * Finds every item matching `lineRegex` (capture 1 = indent) and its position.
 * Blank lines and deeper-indented lines do not end a list; any other line at the
 * same or a shallower indent does.
 */
export function listItems(
  lines: readonly string[],
  lineRegex: RegExp,
  verbatim: ReadonlySet<number> = verbatimLines(lines),
): ListItem[] {
  const items: ListItem[] = [];
  const open: Array<{ indent: number; counter: number; first: RegExpExecArray }> = [];

  lines.forEach((text, line) => {
    if (text.trim() === '') return;
    const indent = text.length - text.trimStart().length;
    const match = verbatim.has(line) ? null : lineRegex.exec(text);

    while ((open[open.length - 1]?.indent ?? -1) > indent) open.pop();
    const current = open[open.length - 1]?.indent === indent ? open[open.length - 1] : undefined;

    if (!match) {
      if (current) open.pop();
      return;
    }
    if (current) current.counter++;
    else open.push({ indent, counter: 0, first: match });
    const list = open[open.length - 1];
    items.push({ line, counter: list.counter, match, first: list.first });
  });

  return items;
}

export interface Replacement {
  /** Text on the line before the replaced range. */
  linePrefix: string;
  oldText: string;
  newText: string;
}

const NUMBER_DOT_RE = /^(\d+)\./;
const PASSED_EVENTS = ['input', 'delete', 'move', 'select', 'undo', 'redo', 'set', 'sync'];

/**
 * True when a transaction looks like Obsidian renumbering a "1. 1. 1." list:
 * nothing but list-number replacements, all of the same old number, and either
 * several of them or the `1.` style itself (a lone `2.` -> `3.` passes).
 */
export function isRenumbering(changes: readonly Replacement[], userEvent: string | undefined): boolean {
  if (userEvent !== undefined && PASSED_EVENTS.some(e => userEvent === e || userEvent.startsWith(e + '.'))) {
    return false;
  }
  const sources = new Set<string>();
  for (const { linePrefix, oldText, newText } of changes) {
    const old = NUMBER_DOT_RE.exec(oldText);
    if (/\S/.test(linePrefix) || !old || !NUMBER_DOT_RE.test(newText)) return false;
    sources.add(old[1]);
  }
  return sources.size === 1 && (changes.length > 1 || sources.has('1'));
}
