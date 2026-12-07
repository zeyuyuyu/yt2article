/**
 * The article format contract.
 *
 * Gemini is asked to write a small Markdown dialect (see `article/prompts.ts`). This module is the
 * single parser for it: the browser uses `parseLine` to render the stream line by line, and the
 * Worker uses `splitChapters` to find a chapter's text for its 5W1H summary. Both sides count
 * chapters the same way, so a chapter index means the same thing everywhere.
 */

export type Block =
  | { kind: 'title'; text: string }
  | { kind: 'chapter'; text: string; seconds?: number }
  | { kind: 'section'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'turn'; speaker: string; text: string }
  | { kind: 'item'; ordered: boolean; text: string }
  | { kind: 'para'; text: string }
  | { kind: 'blank' };

export interface Chapter {
  index: number;
  title: string;
  seconds?: number;
  /** The chapter's Markdown, heading included. */
  markdown: string;
}

const HEADING = /^(#{1,6})\s+(.+)$/;
/** A trailing video timestamp on a chapter heading: `## 标题 [12:34]`. */
const HEADING_TIME = /\s*[[［(（]\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[\]］)）]\s*$/;
/** `**说话人**：…` and the variant with the colon inside the bold, `**说话人：**…`. */
const TURN = /^\*\*([^*\n]{1,40}?)\*\*\s*[:：]\s*|^\*\*([^*\n]{1,40}?)\s*[:：]\s*\*\*\s*/;
const BULLET = /^[-*•]\s+/;
const ORDERED = /^\d{1,3}[.、)]\s+/;

export function parseLine(raw: string): Block {
  const line = raw.trim();
  if (!line || line.startsWith('```') || /^(-{3,}|\*{3,})$/.test(line)) return { kind: 'blank' };

  const heading = HEADING.exec(line);
  if (heading) {
    const level = heading[1].length;
    const text = heading[2].trim();
    if (level === 1) return { kind: 'title', text };
    if (level > 2) return { kind: 'section', text };
    const time = HEADING_TIME.exec(text);
    return time
      ? { kind: 'chapter', text: text.slice(0, time.index).trim(), seconds: toSeconds(time[1]) }
      : { kind: 'chapter', text };
  }

  if (line.startsWith('>')) return { kind: 'quote', text: line.replace(/^>\s?/, '') };

  const turn = TURN.exec(line);
  if (turn) return { kind: 'turn', speaker: (turn[1] ?? turn[2]).trim(), text: line.slice(turn[0].length) };

  if (BULLET.test(line)) return { kind: 'item', ordered: false, text: line.replace(BULLET, '') };
  if (ORDERED.test(line)) return { kind: 'item', ordered: true, text: line.replace(ORDERED, '') };
  return { kind: 'para', text: line };
}

/** Splits an article into its `##` chapters. Text before the first chapter (title, lead) is not a chapter. */
export function splitChapters(markdown: string): Chapter[] {
  const chapters: Chapter[] = [];
  let current: { title: string; seconds?: number; lines: string[] } | undefined;
  const flush = () => {
    if (current) chapters.push({ index: chapters.length, title: current.title, seconds: current.seconds, markdown: current.lines.join('\n').trim() });
  };
  for (const line of markdown.split('\n')) {
    const block = parseLine(line);
    if (block.kind === 'chapter') {
      flush();
      current = { title: block.text, seconds: block.seconds, lines: [] };
    }
    current?.lines.push(line);
  }
  flush();
  return chapters;
}

export function articleTitle(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const block = parseLine(line);
    if (block.kind === 'title') return block.text;
    if (block.kind === 'chapter') return undefined;
  }
  return undefined;
}

export function toSeconds(stamp: string): number {
  return stamp.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
