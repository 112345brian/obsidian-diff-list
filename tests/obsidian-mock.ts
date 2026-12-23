import { StateField } from '@codemirror/state';

export const editorInfoField = StateField.define<{ file?: { path: string } }>({
  create: () => ({ file: { path: 'a.md' } }),
  update: v => v,
});
export const editorLivePreviewField = StateField.define<boolean>({ create: () => true, update: v => v });

export class MarkdownView {}
export class Notice {
  constructor(public message: string) {}
}
export class PluginSettingTab {
  constructor(public app: unknown, public plugin: unknown) {}
}
export class Plugin {
  extensions: any[] = [];
  manifest: any;
  processors: any[] = [];
  constructor(public app: any) {}
  async loadData(): Promise<unknown> { return null; }
  async saveData(_: unknown): Promise<void> {}
  addSettingTab() {}
  registerEvent() {}
  registerEditorExtension(e: unknown) { this.extensions.push(e); }
  registerMarkdownPostProcessor(p: unknown) { this.processors.push(p); }
}

// The DOM helpers Obsidian adds at runtime.
type Info = { text?: string; attr?: Record<string, string> };
const make = (tag: string, o: Info = {}) => {
  const el = document.createElement(tag);
  if (o.text !== undefined) el.textContent = o.text;
  for (const [k, v] of Object.entries(o.attr ?? {})) el.setAttribute(k, v);
  return el;
};
Object.assign(globalThis, { createEl: make, createSpan: (o: Info) => make('span', o) });
(HTMLElement.prototype as any).createEl = function (this: HTMLElement, tag: string, o: Info) {
  return this.appendChild(make(tag, o));
};
