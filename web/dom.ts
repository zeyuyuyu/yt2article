type Child = Node | string | false | null | undefined;

/** `h('p', { class: 'x' }, 'text', child)` — a tiny element builder. Strings become text nodes, so they are never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | boolean | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === true) element.setAttribute(name, '');
    else if (value !== false && value !== undefined) element.setAttribute(name, value);
  }
  for (const child of children) if (child) element.append(child);
  return element;
}

/**
 * Renders the inline Markdown the article uses (`**bold**`) into DOM nodes. While a line is still
 * streaming, an unmatched trailing `**` is dropped instead of flashing on screen.
 */
export function inline(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const parts = text.split('**');
  if (parts.length % 2 === 0) {
    const tail = parts.pop()!;
    parts[parts.length - 1] += tail;
  }
  parts.forEach((part, i) => {
    if (part) fragment.append(i % 2 ? h('strong', {}, part) : part);
  });
  return fragment;
}

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`#${id} is missing from index.html`);
  return element as T;
}

/** Counts readable characters: CJK characters and Latin words, ignoring Markdown syntax. */
export function countWords(markdown: string): number {
  const text = markdown.replace(/^#{1,6}\s+|^>\s?|\*\*|\[[\d:]+\]$/gm, '');
  const cjk = text.match(/[㐀-鿿豈-﫿]/g)?.length ?? 0;
  const latin = text.replace(/[㐀-鿿豈-﫿]/g, ' ').match(/[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*/g)?.length ?? 0;
  return cjk + latin;
}
