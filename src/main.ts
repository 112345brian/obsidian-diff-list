import { App, MarkdownView, Notice, Plugin, PluginSettingTab, editorInfoField, editorLivePreviewField } from 'obsidian';
import type { MarkdownPostProcessorContext, SettingDefinitionItem } from 'obsidian';
import { Annotation, EditorState, Prec, RangeSetBuilder, StateEffect, Transaction } from '@codemirror/state';
import type { ChangeSet, Extension, Line, TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, PluginValue, ViewUpdate } from '@codemirror/view';

import { isRenumbering, lazyListFixes, listItems, verbatimLines } from './lists.js';
import type { Replacement } from './lists.js';
import { renderAlphaList } from './reading.js';
import { indexToAlpha, sliceSectionLines } from './utils.js';

/** Dispatched when settings or frontmatter change, so decorations rebuild. */
const refreshDecorations = StateEffect.define<null>();

// ─── Settings ─────────────────────────────────────────────────────────────────

interface DiffListSettings {
  excludedFolders: string[];
  frontmatterKey: string;
}

const DEFAULT_SETTINGS: DiffListSettings = {
  excludedFolders: [],
  frontmatterKey: 'diff-list',
};

// Returns true when the plugin should leave this note completely untouched.
function isFileExcluded(app: App, filePath: string | undefined, settings: DiffListSettings): boolean {
  if (!filePath) return false;
  if (settings.excludedFolders.some(f => f && (filePath === f || filePath.startsWith(f + '/')))) return true;
  const file = app.vault.getFileByPath(filePath);
  if (!file) return false;
  const fm = app.metadataCache.getFileCache(file)?.frontmatter;
  if (!fm) return false;
  const val: unknown = fm[settings.frontmatterKey];
  return val === false || val === 'false';
}

// ─── Shared helpers ────────────────────────────────────────────────────────────

// Cursor character positions — a replace decoration is skipped only when a
// cursor head or anchor falls inside [from, to], preventing CM6 from snapping
// the cursor to the widget boundary.  Checking the exact range (not the whole
// line) means decorations on the rest of the line stay visible.
function cursorPositions(view: EditorView): number[] {
  const positions: number[] = [];
  for (const r of view.state.selection.ranges) {
    positions.push(r.head);
    if (!r.empty) positions.push(r.anchor);
  }
  return positions;
}

function cursorInRange(cursors: number[], from: number, to: number): boolean {
  return cursors.some(p => p >= from && p <= to);
}

// ─── Feature 1: Block Obsidian's automatic ordered-list renumbering ───────────
//
// Obsidian's list plugin rewrites "1. 1. 1." to "1. 2. 3." via a programmatic
// CM6 transaction. A transaction of its own is cancelled (see isRenumbering).
// Obsidian's "Smart indent lists" instead appends the renumbering to the user's
// own edit, so there the numbers are put back. That only works if this filter
// runs after Obsidian's, hence Prec.highest.

// CM6 only exposes the first userEvent of a merged transaction.
function hasRenumbering(tr: Transaction): boolean {
  const { annotations } = tr as unknown as { annotations?: Array<{ type: unknown; value: unknown }> };
  return annotations?.some(a => a.type === Transaction.userEvent && a.value === 'input.renumber') ?? false;
}

// The user's own changes, recorded before Obsidian appends its renumbering.
const ownChanges = Annotation.define<ChangeSet>();

const recordOwnChanges = Prec.lowest(EditorState.transactionFilter.of(
  tr => tr.docChanged ? [tr, { annotations: ownChanges.of(tr.changes) }] : tr,
));

// What Enter adds to continue a list; its number is Obsidian's, not the user's.
// The second form is Enter on a folded item, which inserts before the next line.
const CONTINUATION_RE = /^(?:\n[ \t>]*(?:\d+\. (?:\[.\] )?)?|[ \t>]*\d+\. (?:\[.\] )?\n)$/;

/** Numbers written by the user's own change, by 0-based line. */
function typedNumbers(tr: Transaction): Map<number, string> {
  const typed = new Map<number, string>();
  const changes = tr.annotation(ownChanges);
  if (!changes) return typed;
  const old = tr.startState.doc;
  const doc = changes.apply(old);
  changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    const removed = old.sliceString(fromA, toA);
    const added = inserted.toString();
    // Obsidian's Enter replaces the character before the cursor with that
    // character plus the new line, so look only past what the change kept.
    let kept = 0;
    while (kept < removed.length && removed[kept] === added[kept]) kept++;
    const start = fromB + kept;
    const text = added.slice(kept);
    if (CONTINUATION_RE.test(text) && !tr.isUserEvent('input.paste')) return;
    const digits = /\d/.test(text + removed.slice(kept));
    for (let n = doc.lineAt(start).number; n <= doc.lineAt(toB).number; n++) {
      const line = doc.line(n);
      const m = /^(\s*)(\d+)\. /.exec(line.text);
      if (!m) continue;
      const from = line.from + m[1].length;
      const to = from + m[2].length;
      // Typing the "." or space of "5. " is what makes it an item, so there the
      // change need not reach the digits. Lines new in this change are not read.
      const madeItem = !removed.includes('\n') && n === doc.lineAt(start).number
        && !/^\s*\d+\. /.test(old.lineAt(fromA).text)
        && start <= line.from + m[0].length && toB >= from;
      // An indent typed just before the number does not count; a digit added or
      // deleted beside it does.
      if (madeItem || (start < to && toB > from) || (digits && start <= to && toB >= from)) {
        typed.set(n - 1, m[2]);
      }
    }
  });
  return typed;
}

function restoreLazyNumbers(tr: Transaction): Transaction | readonly TransactionSpec[] {
  if (['undo', 'redo', 'set', 'sync'].some(e => tr.isUserEvent(e))) return tr;
  let newLine = false;
  tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
    if (inserted.lines > 1) newLine = true;
  });
  // A new line without renumbering may be Enter continuing the list.
  if (!hasRenumbering(tr) && (!newLine || tr.isUserEvent('input.paste'))) return tr;

  const back = tr.changes.invertedDesc;
  const fixes = lazyListFixes(
    tr.startState.doc.toString().split('\n'),
    tr.newDoc.toString().split('\n'),
    line => tr.startState.doc.lineAt(back.mapPos(tr.newDoc.line(line + 1).from, -1)).number - 1,
    typedNumbers(tr),
  );
  if (fixes.length === 0) return tr;
  const changes = fixes.map(f => {
    const start = tr.newDoc.line(f.line + 1).from;
    return { from: start + f.from, to: start + f.to, insert: f.insert };
  });
  return [tr, { changes, sequential: true }];
}

function makePreventListRenumbering(plugin: DiffListPlugin): Extension {
  return Prec.highest(EditorState.transactionFilter.of(
    (tr): TransactionSpec | readonly TransactionSpec[] => {
      if (!tr.docChanged) return tr;

      const filePath = tr.startState.field(editorInfoField, false)?.file?.path;
      if (isFileExcluded(plugin.app, filePath, plugin.settings)) return tr;

      const changes: Replacement[] = [];
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        const line = tr.startState.doc.lineAt(fromA);
        changes.push({
          linePrefix: tr.startState.doc.sliceString(line.from, fromA),
          oldText: tr.startState.doc.sliceString(fromA, toA),
          newText: inserted.toString(),
        });
      });

      return isRenumbering(changes, tr.annotation(Transaction.userEvent)) ? [] : restoreLazyNumbers(tr);
    },
  ));
}

// ─── Feature 1b & 2a: ViewPlugin factory for group-numbered lists ─────────────
//
// Both the numeric ("1. 1. 1." → "1. 2. 3.") and alpha ("a. a. a." → "a. b. c.")
// features share identical group-scan logic; only the regex and label math differ.

interface ListGroupConfig {
  lineRegex: RegExp;
  getIndent(m: RegExpExecArray): string;
  makeLabel(counter: number, groupFirstMatch: RegExpExecArray): string;
  makeReplaceSpan(line: Line, indent: string, m: RegExpExecArray): { from: number; to: number };
  needsDecoration(counter: number, groupFirstMatch: RegExpExecArray, m: RegExpExecArray): boolean;
  // When set, a line decoration with this class is added to every item in the group.
  lineClass?: string;
}

class ListLabelWidget extends WidgetType {
  constructor(private readonly label: string) {
    super();
  }
  override toDOM(): HTMLElement {
    return createSpan({ text: this.label });
  }
  override eq(other: ListLabelWidget): boolean {
    return this.label === other.label;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

function buildGroupDecorations(
  view: EditorView,
  config: ListGroupConfig,
  plugin: DiffListPlugin,
): DecorationSet {
  // Source mode shows the source.
  if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;
  const filePath = view.state.field(editorInfoField, false)?.file?.path;
  if (isFileExcluded(plugin.app, filePath, plugin.settings)) return Decoration.none;

  const doc = view.state.doc;
  const lines = doc.toString().split('\n');
  const cursors = cursorPositions(view);
  const builder = new RangeSetBuilder<Decoration>();

  for (const item of listItems(lines, config.lineRegex, verbatimLines(lines))) {
    const line = doc.line(item.line + 1);
    if (!view.visibleRanges.some(r => line.to >= r.from && line.from <= r.to)) continue;

    // Line decoration (e.g. CSS list-item styling) applied to every item.
    if (config.lineClass) {
      builder.add(line.from, line.from, Decoration.line({ class: config.lineClass }));
    }
    if (!config.needsDecoration(item.counter, item.first, item.match)) continue;

    const span = config.makeReplaceSpan(line, config.getIndent(item.match), item.match);
    if (cursorInRange(cursors, span.from, span.to)) continue;
    builder.add(span.from, span.to, Decoration.replace({
      widget: new ListLabelWidget(config.makeLabel(item.counter, item.first)),
    }));
  }

  return builder.finish();
}

function makeListViewPlugin(config: ListGroupConfig, plugin: DiffListPlugin): Extension {
  class GroupListPluginValue implements PluginValue {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildGroupDecorations(view, config, plugin);
    }
    update(u: ViewUpdate): void {
      const refresh =
        u.transactions.some(tr => tr.effects.some(e => e.is(refreshDecorations))) ||
        u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false);
      if (u.docChanged || u.viewportChanged || u.selectionSet || refresh)
        this.decorations = buildGroupDecorations(u.view, config, plugin);
    }
  }
  return Prec.highest(ViewPlugin.fromClass(GroupListPluginValue, { decorations: v => v.decorations }));
}

// Numeric list config: displays "1. 1. 1." as "1. 2. 3." in the editor.
const numericListConfig: ListGroupConfig = {
  lineRegex: /^(\s*)(\d+)\. /,
  getIndent: m => m[1],
  makeLabel: (counter, firstMatch) => String(parseInt(firstMatch[2], 10) + counter),
  makeReplaceSpan: (line, indent, m) => ({
    from: line.from + indent.length,
    to: line.from + indent.length + m[2].length,
  }),
  needsDecoration: (counter, firstMatch, m) =>
    counter > 0 && parseInt(m[2], 10) !== parseInt(firstMatch[2], 10) + counter,
};

// Alpha list config: displays "a. a. a." as "a. b. c." in the editor.
// lineClass gives each item list-item styling in Live Preview (since "a. " is not
// valid markdown list syntax and Obsidian's parser doesn't style it as a list).
const alphaListConfig: ListGroupConfig = {
  lineRegex: /^(\s*)a\. /,
  getIndent: m => m[1],
  makeLabel: counter => indexToAlpha(counter),
  makeReplaceSpan: (line, indent) => ({
    from: line.from + indent.length,
    to: line.from + indent.length + 1, // replace just the 'a' character
  }),
  needsDecoration: counter => counter > 0,
  lineClass: 'diff-list-alpha-item',
};

// ─── Feature 2b: MarkdownPostProcessor for reading view ───────────────────────
//
// Uses sectionInfo.lineStart/lineEnd to slice the correct lines from
// sectionInfo.text (which is the whole file, not just the section).

const ALPHA_LIST_RE = /^(\s*)a\. /;

function processAlphaLists(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
  const sectionInfo = ctx.getSectionInfo(el);
  if (!sectionInfo) return;

  const sectionLines = sliceSectionLines(sectionInfo.text, sectionInfo.lineStart, sectionInfo.lineEnd);
  if (sectionLines.length === 0) return;
  if (!sectionLines.every(line => ALPHA_LIST_RE.test(line))) return;

  renderAlphaList(el, sectionLines.length);
}

// ─── Settings tab ─────────────────────────────────────────────────────────────

class DiffListSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: DiffListPlugin) {
    super(app, plugin);
  }

  override getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    if (key === 'excludedFolders') return s.excludedFolders.join('\n');
    return (s as unknown as Record<string, unknown>)[key];
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings;
    if (key === 'excludedFolders') {
      s.excludedFolders = String(value).split('\n').map(v => v.trim()).filter(Boolean);
    } else if (key === 'frontmatterKey') {
      s.frontmatterKey = String(value).trim() || 'diff-list';
    } else {
      (s as unknown as Record<string, unknown>)[key] = value;
    }
    await this.plugin.saveSettings();
    this.plugin.refreshViews();
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: 'Frontmatter key',
        desc: "Set this key to false in a note's front matter to disable Diff List for that note. Example: diff-list: false",
        control: { type: 'text', key: 'frontmatterKey', placeholder: 'diff-list' },
      },
      {
        name: 'Excluded folders',
        desc: 'One vault-relative folder path per line. Notes inside these folders are skipped.',
        control: { type: 'textarea', key: 'excludedFolders', placeholder: 'folder/subfolder' },
      },
    ];
  }
}

// ─── Plugin entry point ───────────────────────────────────────────────────────

export default class DiffListPlugin extends Plugin {
  settings: DiffListSettings = { ...DEFAULT_SETTINGS };
  private unreadable = false;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new DiffListSettingTab(this.app, this));

    // Feature 1: cancel automatic renumbering of ordered lists
    this.registerEditorExtension([recordOwnChanges, makePreventListRenumbering(this)]);

    // Feature 1b: display "1. 1. 1." as "1. 2. 3." in Live Preview editor
    this.registerEditorExtension(makeListViewPlugin(numericListConfig, this));

    // Feature 2a: decorate "a. a. a." lines in the source editor
    this.registerEditorExtension(makeListViewPlugin(alphaListConfig, this));

    // Feature 2b: replace rendered paragraphs with <ol type="a"> in reading view
    this.registerMarkdownPostProcessor((el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
      if (isFileExcluded(this.app, ctx.sourcePath, this.settings)) return;
      processAlphaLists(el, ctx);
    });

    // The metadata cache updates after the edit, so the opt-out key needs its own refresh.
    const optOut = new Map<string, boolean>();
    this.registerEvent(this.app.metadataCache.on('changed', (file, _data, cache) => {
      const value: unknown = cache.frontmatter?.[this.settings.frontmatterKey];
      const off = value === false || value === 'false';
      if ((optOut.get(file.path) ?? false) === off) return;
      optOut.set(file.path, off);
      this.refreshViews(file.path);
    }));
  }

  async onExternalSettingsChange(): Promise<void> {
    // A half-synced file reads as nothing; keep what is live rather than save defaults over it.
    const data = await this.readData();
    if (!data) return;
    this.unreadable = false;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.refreshViews();
  }

  private async readData(): Promise<Partial<DiffListSettings> | undefined> {
    const data: unknown = await this.loadData().catch(() => undefined);
    return typeof data === 'object' && data !== null ? data : undefined;
  }

  /** Rebuilds decorations and Reading view; limited to notes at `path` if given. */
  refreshViews(path?: string): void {
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      if (path !== undefined && view.file?.path !== path) return;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      cm?.dispatch({ effects: refreshDecorations.of(null) });
      view.previewMode.rerender(true);
    });
  }

  async loadSettings(): Promise<void> {
    const data = await this.readData();
    // Nothing read is normal on a first run, but not when the file is there.
    this.unreadable = !data && (await this.app.vault.adapter.exists(`${this.manifest.dir}/data.json`));
    if (this.unreadable) {
      new Notice("Diff List couldn't read its settings file, so it is not saving changes. Reload the plugin once the file has synced.");
    }
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
  }

  async saveSettings(): Promise<void> {
    if (this.unreadable) return;
    await this.saveData(this.settings);
  }
}
