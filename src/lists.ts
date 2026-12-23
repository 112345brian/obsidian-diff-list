// Pure list logic: no Obsidian or CodeMirror imports, so it can be tested directly.

// Captures an optional list marker before the fence ("1. ```bash").
const FENCE_RE = /^\s*((?:[-*+]|\d+[.)]|[a-z]\.)\s+(?:\[.\]\s+)?)?(`{3,}|~{3,})(.*)$/;

/** Width of leading text in columns, with tab stops every four. */
function columns(text: string): number {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? 4 - (width % 4) : 1;
  return width;
}

/**
 * 0-based indexes of lines inside YAML frontmatter or a fenced code block. A
 * fence opened on a list line leaves that line out: it is still a list item.
 */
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

  // `column` is where a list item's content starts; a shallower line ends the item.
  let fence: { marker: string; column: number } | null = null;
  for (let i = start; i < lines.length; i++) {
    const text = lines[i] ?? '';
    const m = FENCE_RE.exec(text);
    if (fence && text.trim() !== '' && columns(/^\s*/.exec(text)![0]) < fence.column) {
      fence = null;
    }
    if (fence) {
      found.add(i);
      if (m && !m[1] && m[2].startsWith(fence.marker) && m[3].trim() === '') fence = null;
    } else if (m && !(m[2].startsWith('`') && m[3].includes('`'))) {
      if (!m[1]) found.add(i);
      // After the bullet, not after a task box: that is where continuation lines sit.
      fence = { marker: m[2], column: m[1] ? columns(/^\s*\S+\s+/.exec(text)![0]) : 0 };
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

/** Groups items into their lists. */
function lists(items: readonly ListItem[]): ListItem[][] {
  const groups = new Map<RegExpExecArray, ListItem[]>();
  for (const item of items) groups.set(item.first, [...(groups.get(item.first) ?? []), item]);
  return [...groups.values()];
}

const NUMBERED_RE = /^(\s*)(\d+)\. /;

/**
 * Finds numbers to put back after an edit to a "1. 1. 1." list: every item of a
 * list whose items came from such a list should still carry its number.
 * `oldLineOf` maps a 0-based new line to the old line it came from. `typed` holds
 * the numbers the user's own change wrote, by new line: if one differs from the
 * list's number, the user is renumbering, and that list is left alone.
 */
export function lazyListFixes(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldLineOf: (newLine: number) => number,
  typed: ReadonlyMap<number, string> = new Map(),
): Array<{ line: number; from: number; to: number; insert: string }> {
  // Old item line -> the list's repeated number, or null for any other list.
  const before = new Map<number, string | null>();
  for (const list of lists(listItems(oldLines, NUMBERED_RE))) {
    const number = list[0].match[2];
    const lazy = list.every(i => i.match[2] === number) && (list.length > 1 || number === '1');
    for (const item of list) before.set(item.line, lazy ? number : null);
  }

  const fixes: Array<{ line: number; from: number; to: number; insert: string }> = [];
  for (const list of lists(listItems(newLines, NUMBERED_RE))) {
    const sources = new Set(
      list.map(i => before.get(oldLineOf(i.line))).filter(v => v !== undefined),
    );
    const [number] = sources;
    if (sources.size !== 1 || !number) continue;
    if (list.some(i => (typed.get(i.line) ?? number) !== number)) continue;
    for (const { line, match } of list) {
      if (match[2] === number) continue;
      const from = match[1].length;
      fixes.push({ line, from, to: from + match[2].length, insert: number });
    }
  }
  return fixes;
}
