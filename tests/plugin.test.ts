import { EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { editorInfoField, editorLivePreviewField } from './obsidian-mock';
import DiffListPlugin from '../src/main';

async function load() {
  const app = {
    vault: { getFileByPath: () => null },
    metadataCache: { getFileCache: () => null, on: () => ({}) },
  };
  const plugin = new (DiffListPlugin as any)(app);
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
