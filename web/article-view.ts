import { formatTime, parseLine, type Block } from '../src/shared/markdown';
import { FIVE_W_ONE_H, type FiveW1H } from '../src/shared/types';
import { h, inline } from './dom';

/** The start of a line whose Markdown marker has arrived but not the text it marks. */
const UNFINISHED_MARKER = /^\s*(#{1,6}|[-*•]|\d{1,3}[.、)]|\*\*[^*\n]*)\s*$/;

export interface ArticleHooks {
  summarize(index: number): Promise<FiveW1H>;
  seek(seconds: number): void;
}

interface ChapterView {
  index: number;
  button: HTMLButtonElement;
  panel: HTMLElement;
  summary?: FiveW1H;
  loading?: boolean;
}

const LABELS: Record<keyof FiveW1H, [string, string]> = {
  who: ['Who', '人物'],
  what: ['What', '事件'],
  when: ['When', '时间'],
  where: ['Where', '地点 / 领域'],
  why: ['Why', '原因'],
  how: ['How', '方式'],
};
const SPEAKER_HUES = 4;

/**
 * Renders the article as it streams. Complete lines are parsed with the shared `parseLine` and
 * committed once; only the unfinished last line is redrawn on each delta. Committed blocks are never
 * re-rendered, so an open 5W1H panel or a text selection survives while the stream continues.
 */
export class ArticleView {
  markdown = '';
  private pending = '';
  private live?: HTMLElement;
  /** Where blocks go: the root before the first chapter, then the current chapter's section. */
  private container: HTMLElement;
  private list?: HTMLElement;
  private readonly chapters: ChapterView[] = [];
  private readonly speakers = new Map<string, number>();
  private sectionCount = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly toc: HTMLElement,
    private readonly hooks: ArticleHooks,
  ) {
    this.container = root;
    root.replaceChildren();
    toc.replaceChildren();
  }

  get chapterCount(): number {
    return this.chapters.length;
  }

  append(text: string): void {
    this.markdown += text;
    const lines = (this.pending + text).split('\n');
    this.pending = lines.pop()!;
    this.live?.remove();
    for (const line of lines) this.commit(parseLine(line));
    this.drawLive();
  }

  /** Ends the stream. The last chapter can only be summarised if the article finished normally. */
  finish(complete: boolean): void {
    this.live?.remove();
    if (this.pending) this.commit(parseLine(this.pending));
    this.pending = '';
    this.live = undefined;
    if (complete) this.chapters.at(-1)?.button.removeAttribute('disabled');
  }

  /** Pre-fills summaries the server already has (when opening a saved article). */
  setSummaries(summaries: Record<number, FiveW1H>): void {
    for (const [index, summary] of Object.entries(summaries)) {
      const chapter = this.chapters[Number(index)];
      if (chapter) chapter.summary = summary;
    }
  }

  private commit(block: Block): void {
    if (block.kind === 'blank') return;
    if (block.kind !== 'item') this.list = undefined;

    if (block.kind === 'title') {
      this.root.append(h('h1', { class: 'title', id: 'top' }, block.text));
      this.toc.append(h('a', { href: '#top', class: 'toc-title' }, block.text));
      document.title = `${block.text} · 对话成文`;
    } else if (block.kind === 'chapter') {
      this.openChapter(block.text, block.seconds);
    } else if (block.kind === 'section') {
      const id = `s${++this.sectionCount}`;
      this.toc.append(h('a', { href: `#${id}`, class: 'toc-section' }, block.text));
      this.container.append(h('h3', { id }, block.text));
    } else if (block.kind === 'item') {
      // Lists stay open across blank lines, so "1." "2." separated by blank lines keep their numbering.
      const tag = block.ordered ? 'ol' : 'ul';
      if (this.list?.tagName.toLowerCase() !== tag) this.container.append((this.list = h(tag)));
      this.list.append(h('li', {}, inline(block.text)));
    } else {
      this.container.append(this.paragraph(block));
    }
  }

  private paragraph(block: Extract<Block, { kind: 'quote' | 'turn' | 'para' | 'item' }>): HTMLElement {
    switch (block.kind) {
      case 'quote':
        return h('blockquote', { class: 'lead' }, inline(block.text));
      case 'turn':
        return h('p', { class: 'turn' }, h('span', { class: `speaker hue-${this.hueOf(block.speaker)}` }, block.speaker), '：', inline(block.text));
      default:
        return h('p', {}, inline(block.text));
    }
  }

  /** Draws the unfinished last line in the shape it is going to have, with a blinking caret. */
  private drawLive(): void {
    const block = parseLine(this.pending);
    // A bare marker (`###`, `-`, `**Jen`) is still taking shape: show nothing rather than the raw symbols.
    if (block.kind === 'blank' || UNFINISHED_MARKER.test(this.pending)) {
      this.live = undefined;
      return;
    }
    this.live =
      block.kind === 'title' ? h('h1', { class: 'title' }, block.text)
      : block.kind === 'chapter' ? h('h2', {}, h('span', { class: 'chapter-title' }, block.text))
      : block.kind === 'section' ? h('h3', {}, block.text)
      : this.paragraph(block);
    this.live.classList.add('live');
    this.container.append(this.live);
  }

  private openChapter(title: string, seconds?: number): void {
    // A new heading means the previous chapter is complete; the server saved it before sending this line.
    this.chapters.at(-1)?.button.removeAttribute('disabled');

    const index = this.chapters.length;
    const id = `c${index + 1}`;
    const heading = h('h2', { id }, h('span', { class: 'chapter-title' }, title));
    if (seconds !== undefined) {
      const stamp = h('button', { class: 'timestamp', type: 'button', title: '从这里播放视频' }, formatTime(seconds));
      stamp.addEventListener('click', () => this.hooks.seek(seconds));
      heading.append(stamp);
    }
    const button = h('button', { class: 'w5h-button', type: 'button', disabled: true, 'aria-expanded': 'false', title: '查看本章的 5W1H 总结' }, '5W1H');
    heading.append(button);
    const panel = h('div', { class: 'w5h-panel', hidden: true });
    this.container = h('section', { class: 'chapter' }, heading, panel);
    this.root.append(this.container);
    this.toc.append(h('a', { href: `#${id}`, class: 'toc-chapter' }, title));

    const chapter: ChapterView = { index, button, panel };
    button.addEventListener('click', () => void this.toggleSummary(chapter));
    this.chapters.push(chapter);
  }

  private async toggleSummary(chapter: ChapterView): Promise<void> {
    if (chapter.loading) return;
    if (!chapter.panel.hidden) return this.showPanel(chapter, false);
    if (chapter.summary) return this.drawSummary(chapter, chapter.summary);

    chapter.loading = true;
    chapter.button.classList.add('loading');
    chapter.panel.replaceChildren(h('div', { class: 'w5h-note' }, h('span', { class: 'spinner' }), '正在结合整期视频总结本章…'));
    this.showPanel(chapter, true);
    try {
      chapter.summary = await this.hooks.summarize(chapter.index);
      this.drawSummary(chapter, chapter.summary);
    } catch (error) {
      const retry = h('button', { type: 'button', class: 'link' }, '重试');
      retry.addEventListener('click', () => {
        this.showPanel(chapter, false);
        void this.toggleSummary(chapter);
      });
      chapter.panel.replaceChildren(h('div', { class: 'w5h-note error' }, (error as Error).message, ' ', retry));
    } finally {
      chapter.loading = false;
      chapter.button.classList.remove('loading');
    }
  }

  private drawSummary(chapter: ChapterView, summary: FiveW1H): void {
    const rows = FIVE_W_ONE_H.flatMap((key) => [
      h('dt', {}, h('b', {}, LABELS[key][0]), h('span', {}, LABELS[key][1])),
      h('dd', {}, summary[key]),
    ]);
    chapter.panel.replaceChildren(h('dl', { class: 'w5h-grid' }, ...rows));
    this.showPanel(chapter, true);
  }

  private showPanel(chapter: ChapterView, open: boolean): void {
    chapter.panel.hidden = !open;
    chapter.button.setAttribute('aria-expanded', String(open));
    chapter.button.classList.toggle('active', open);
  }

  /** A speaker keeps one colour throughout, assigned in order of first appearance. */
  private hueOf(speaker: string): number {
    if (!this.speakers.has(speaker)) this.speakers.set(speaker, this.speakers.size % SPEAKER_HUES);
    return this.speakers.get(speaker)!;
  }
}
