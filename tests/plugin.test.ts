import { EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { editorInfoField, editorLivePreviewField } from './obsidian-mock';
import DiffListPlugin from '../src/main';

async function load(loadData?: () => Promise<unknown>, exists = false) {
  const app = {
    vault: { getFileByPath: () => null, adapter: { exists: async () => exists } },
    workspace: { iterateAllLeaves: () => {} },
    metadataCache: { getFileCache: () => null, on: () => ({}) },
  };
  const plugin = new (DiffListPlugin as any)(app);
  plugin.manifest = { dir: 'plugins/x' };
  if (loadData) plugin.loadData = loadData;
  await plugin.onload();
  return plugin;
}

async function makeState(doc: string, live = true) {
  const plugin = await load();
  return EditorState.create({
    doc,
    extensions: [editorInfoField, editorLivePreviewField.init(() => live), ...plugin.extensions],
  });
}

/** Replaces the number on each given 1-based line, as one transaction. */
async function renumber(doc: string, edits: [number, string][], userEvent?: string) {
  const state = await makeState(doc);
  const changes = edits.map(([n, to]) => {
    const line = state.doc.line(n);
    const m = /^(\s*)(\d+\.)/.exec(line.text)!;
    return { from: line.from + m[1]!.length, to: line.from + m[0].length, insert: to };
  });
  const tr = state.update({ changes, annotations: userEvent ? Transaction.userEvent.of(userEvent) : [] });
  return tr.state.doc.toString();
}

describe('renumber blocker', () => {
  it('blocks rewriting a 1. 1. 1. list', async () => {
    expect(await renumber('1. a\n1. b\n1. c', [[2, '2.'], [3, '3.']])).toBe('1. a\n1. b\n1. c');
    expect(await renumber('1. a\n1. b', [[2, '2.']])).toBe('1. a\n1. b');
  });
  it('passes a single bump that is not the 1. style', async () => {
    expect(await renumber('1. a\n2. b', [[2, '3.']])).toBe('1. a\n3. b');
  });
  it('passes mixed sources and set events', async () => {
    expect(await renumber('2. a\n3. b', [[1, '3.'], [2, '4.']])).toBe('3. a\n4. b');
    expect(await renumber('1. a\n1. b', [[2, '2.']], 'set')).toBe('1. a\n2. b');
  });
});

async function shown(doc: string, live = true) {
  const state = await makeState(doc, live);
  const view = new EditorView({ state: state.update({ selection: { anchor: state.doc.length } }).state, parent: document.body });
  const text = [...view.dom.querySelectorAll('.cm-line')].map(l => l.textContent);
  view.destroy();
  return text;
}

describe('editor numbering', () => {
  it('numbers a simple list', async () => {
    expect(await shown('1. a\n1. b\n')).toEqual(['1. a', '2. b', '']);
  });
  it('continues past nested items and blank lines', async () => {
    expect(await shown('1. a\n   1. x\n   1. y\n1. b\n\n1. c\n')).toEqual(
      ['1. a', '   1. x', '   2. y', '2. b', '', '3. c', '']);
  });
  it('keeps the start number and restarts after a paragraph', async () => {
    expect(await shown('3. a\n3. b\n\ntext\n\n1. c\n')).toEqual(['3. a', '4. b', '', 'text', '', '1. c', '']);
  });
  it('leaves code and frontmatter alone', async () => {
    const doc = '---\nk:\n1. a\n1. b\n---\n```\n1. a\n1. b\na. x\na. y\n```\n';
    expect(await shown(doc)).toEqual(doc.split('\n'));
  });
  it('shows the source in Source mode', async () => {
    expect(await shown('1. a\n1. b\n', false)).toEqual(['1. a', '1. b', '']);
  });
});

describe('reading view alpha lists', () => {
  async function render(html: string, source: string) {
    const plugin = await load();
    const el = document.createElement('div');
    el.innerHTML = html;
    const lines = source.split('\n').length;
    plugin.processors[0](el, {
      sourcePath: 'a.md',
      getSectionInfo: () => ({ text: source, lineStart: 0, lineEnd: lines - 1 }),
    });
    return el.innerHTML;
  }
  it('keeps links and formatting', async () => {
    expect(await render(
      '<p dir="auto">a. <a href="x">x</a> one<br>\na. <strong>two</strong></p>',
      'a. [[x]] one\na. **two**',
    )).toBe('<ol type="a"><li><a href="x">x</a> one</li><li><strong>two</strong></li></ol>');
  });
  it('handles soft line breaks', async () => {
    expect(await render('<p>a. one\na. two</p>', 'a. one\r\na. two')).toBe('<ol type="a"><li>one</li><li>two</li></ol>');
  });
  it('leaves a mixed paragraph and a missing section untouched', async () => {
    expect(await render('<p>a. one<br>\nprose</p>', 'a. one\nprose')).toBe('<p>a. one<br>\nprose</p>');
  });
});

// Obsidian 1.16's "Smart indent lists" filter, reduced to its renumbering: it
// runs before plugin filters and appends its changes to the user's transaction.
const smartLists = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || tr.isUserEvent('set') || tr.isUserEvent('input.renumber')) return tr;
  const changes: { from: number; to: number; insert: string }[] = [];
  let previous: number | null = null;
  for (let n = 1; n <= tr.newDoc.lines; n++) {
    const line = tr.newDoc.line(n);
    const m = /^(\s*)(\d+)\. /.exec(line.text);
    if (!m) { previous = null; continue; }
    const next: number = previous === null ? Number(m[2]) : previous + 1;
    if (String(next) !== m[2]) {
      changes.push({ from: line.from + m[1]!.length, to: line.from + m[1]!.length + m[2]!.length, insert: String(next) });
    }
    previous = next;
  }
  return changes.length ? [tr, { changes, sequential: true, userEvent: 'input.renumber' }] : tr;
});

describe('merged Smart lists renumbering', () => {
  async function edit(doc: string, from: number, insert: string, userEvent = 'input.type') {
    const plugin = await load();
    const state = EditorState.create({
      doc,
      extensions: [editorInfoField, editorLivePreviewField, smartLists, ...plugin.extensions],
    });
    return state.update({ changes: { from, insert }, userEvent }).state.doc.toString();
  }
  it('keeps a 1. 1. 1. list while typing in an item', async () => {
    expect(await edit('1. a\n1. b\n1. c', 4, 'x')).toBe('1. ax\n1. b\n1. c');
  });
  it('keeps it when Enter continues the list', async () => {
    expect(await edit('1. a\n1. b', 4, '\n2. ')).toBe('1. a\n1. \n1. b');
    expect(await edit('1. a\n1. b', 9, '\n2. ')).toBe('1. a\n1. b\n1. ');
    expect(await edit('1. a', 4, '\n2. ')).toBe('1. a\n1. ');
  });
  it('leaves an ascending list to Obsidian', async () => {
    expect(await edit('1. a\n2. b', 4, '\n2. ')).toBe('1. a\n2. \n3. b');
  });
  it('does not touch a number typed on an existing line', async () => {
    expect(await edit('1. a\n\ntext', 6, '7. ')).toBe('1. a\n\n7. text');
  });
});

describe('fences opened on a list line', () => {
  it('ends the block at its closer and numbers what follows', async () => {
    const doc = '1. ```bash\n   1. in\n   1. in\n   ```\n1. b\n\ntext\n\n1. c\n1. d\n';
    expect(await shown(doc)).toEqual(
      ['1. ```bash', '   1. in', '   1. in', '   ```', '2. b', '', 'text', '', '1. c', '2. d', '']);
  });
  it('handles a fence after a task box', async () => {
    const doc = '- [ ] ```\n  1. in\n  1. in\n  ```\n1. a\n1. b\n';
    expect(await shown(doc)).toEqual(['- [ ] ```', '  1. in', '  1. in', '  ```', '1. a', '2. b', '']);
  });
  it('ends an unclosed one with its list item', async () => {
    expect((await shown('- ```\n  x\n\n1. a\n1. b\n')).slice(3, 5)).toEqual(['1. a', '2. b']);
  });
});

describe('half-synced settings', () => {
  it('keeps live settings on an unreadable reload', async () => {
    const plugin = await load();
    plugin.settings.excludedFolders = ['keep'];
    plugin.loadData = async () => { throw new SyntaxError('half'); };
    await plugin.onExternalSettingsChange();
    plugin.loadData = async () => null;
    await plugin.onExternalSettingsChange();
    expect(plugin.settings.excludedFolders).toEqual(['keep']);
  });
  it('never saves over a data.json it could not read at startup', async () => {
    const plugin = await load(async () => { throw new SyntaxError('half'); }, true);
    let saved = false;
    plugin.saveData = async () => { saved = true; };
    await plugin.saveSettings();
    expect(saved).toBe(false);
  });
});

describe('numbers the user typed', () => {
  async function replace(doc: string, from: number, to: number, insert: string, userEvent = 'input.type') {
    const plugin = await load();
    const state = EditorState.create({
      doc,
      extensions: [editorInfoField, editorLivePreviewField, smartLists, ...plugin.extensions],
    });
    return state.update({ changes: { from, to, insert }, userEvent }).state.doc.toString();
  }
  const lazy = '1. a\n1. b\n1. c';
  it('restarts a lazy list at a new first number', async () => {
    expect(await replace(lazy, 0, 1, '5')).toBe('5. a\n6. b\n7. c');
    expect(await replace(lazy, 1, 1, '0')).toBe('10. a\n11. b\n12. c');
  });
  it('lets a lazy list be made ascending by hand', async () => {
    expect(await replace(lazy, 5, 6, '2')).toBe('1. a\n2. b\n3. c');
  });
  it('keeps numbers in dropped or inserted blocks', async () => {
    expect(await replace('1. a\n1. b', 9, 9, '\n4. d\n5. e', 'input.drop')).toBe('1. a\n2. b\n3. d\n4. e');
  });
  it('still keeps the list lazy when the typed number matches', async () => {
    expect(await replace('1. a\n1. b\ntext', 10, 10, '1. ')).toBe('1. a\n1. b\n1. text');
    expect(await replace(lazy, 9, 9, '\n1. x\n1. y', 'input.paste')).toBe('1. a\n1. b\n1. x\n1. y\n1. c');
  });
  it('still undoes renumbering when a whole item is indented', async () => {
    expect(await replace(lazy, 5, 5, '\t')).toBe('1. a\n\t1. b\n1. c');
  });
});

describe('tab-indented fences in list items', () => {
  it.each([
    ['top level', '- ```\n\t# x\n\t```\n\n1. a\n1. b\n'],
    ['nested', '\t- ```\n\t\t# x\n\t\t```\n\n1. a\n1. b\n'],
  ])('%s', async (_name, doc) => {
    expect((await shown(doc)).slice(4, 6)).toEqual(['1. a', '2. b']);
  });
});

// Transaction shapes copied from Obsidian 1.16.2's editor commands.
describe("Obsidian's own editing commands on a 1. 1. 1. list", () => {
  type Change = { from: number; to?: number; insert?: string };
  async function run(doc: string, changes: Change[], userEvent: string) {
    const plugin = await load();
    const state = EditorState.create({
      doc,
      extensions: [editorInfoField, editorLivePreviewField, smartLists, ...plugin.extensions],
    });
    return state.update({ changes, userEvent }).state.doc.toString();
  }
  /** Enter replaces the character before the cursor with it plus the new line. */
  const enter = (doc: string, cursor: number, marker: string, trailing = 0) => run(doc, [
    { from: cursor - 1, to: cursor, insert: doc.charAt(cursor - 1) + '\n' + marker },
    ...(trailing ? [{ from: cursor, to: cursor + trailing }] : []),
  ], 'input.type');

  it('Enter at the end of an item', async () => {
    expect(await enter('1. a\n1. b', 4, '2. ')).toBe('1. a\n1. \n1. b');
    expect(await enter('1. a\n1. b', 9, '2. ')).toBe('1. a\n1. b\n1. ');
    expect(await enter('1. a', 4, '2. ')).toBe('1. a\n1. ');
    expect(await enter('1. 5\n1. b', 4, '2. ')).toBe('1. 5\n1. \n1. b');
  });
  it('Enter in the middle of an item, with spaces after the cursor', async () => {
    expect(await enter('1. a  c\n1. b', 4, '2. ', 2)).toBe('1. a\n1. c\n1. b');
  });
  it('Enter on a task item and on a nested item', async () => {
    expect(await enter('1. [ ] a\n1. b', 8, '2. [ ] ')).toBe('1. [ ] a\n1. [ ] \n1. b');
    expect(await enter('- x\n\t1. a\n\t1. b', 9, '\t2. ')).toBe('- x\n\t1. a\n\t1. \n\t1. b');
  });
  it('Enter on a folded item inserts the line before the next one', async () => {
    expect(await run('1. a\n\t- sub\n1. b', [{ from: 12, insert: '2. \n' }], 'input.type'))
      .toBe('1. a\n\t- sub\n1. \n1. b');
  });
  it('Tab, Shift-Tab and Backspace', async () => {
    const doc = '1. a\n1. b\n1. c';
    expect(await run(doc, [{ from: 5, insert: '\t' }], 'input.indent')).toBe('1. a\n\t1. b\n1. c');
    expect(await run('1. a\n\t1. b\n1. c', [{ from: 5, to: 6 }], 'delete.dedent')).toBe(doc);
    expect(await run(doc, [{ from: 8, to: 9 }], 'delete.backward')).toBe('1. a\n1. \n1. c');
  });
  it('counts a deleted digit as typing', async () => {
    expect(await run('10. a\n10. b', [{ from: 1, to: 2 }], 'delete.backward')).toBe('1. a\n2. b');
  });
});

describe('a new item typed above a 1. 1. 1. list', () => {
  async function type(doc: string, from: number, insert: string) {
    const plugin = await load();
    const state = EditorState.create({
      doc,
      extensions: [editorInfoField, editorLivePreviewField, smartLists, ...plugin.extensions],
    });
    return state.update({ changes: { from, insert }, userEvent: 'input.type' }).state.doc.toString();
  }

  it('keeps the number when the space makes the line an item', async () => {
    expect(await type('5.\n1. a\n1. b', 2, ' ')).toBe('5. \n6. a\n7. b');
  });
  it('stays lazy when the new item is also 1.', async () => {
    expect(await type('1.\n1. a\n1. b', 2, ' ')).toBe('1. \n1. a\n1. b');
  });
});
