import { describe, expect, it } from 'vitest';
import { articleTitle, formatTime, parseLine, splitChapters, toSeconds } from '../src/shared/markdown';

describe('parseLine', () => {
  it('reads headings by level', () => {
    expect(parseLine('# 对话安德森：AI革命的万亿美金之问')).toEqual({ kind: 'title', text: '对话安德森：AI革命的万亿美金之问' });
    expect(parseLine('### AI公司的收入增长')).toEqual({ kind: 'section', text: 'AI公司的收入增长' });
    expect(parseLine('#### 更深的标题')).toEqual({ kind: 'section', text: '更深的标题' });
  });

  it('takes a trailing timestamp off a chapter heading', () => {
    expect(parseLine('## 智能经济：收入爆发与成本塌陷 [9:11]')).toEqual({ kind: 'chapter', text: '智能经济：收入爆发与成本塌陷', seconds: 551 });
    expect(parseLine('## 社会镜像 ［1:08:44］')).toEqual({ kind: 'chapter', text: '社会镜像', seconds: 4124 });
    expect(parseLine('## 没有时间的章节')).toEqual({ kind: 'chapter', text: '没有时间的章节' });
  });

  it('recognises speaker turns with either colon placement', () => {
    expect(parseLine('**Jen**：目前AI公司的商业表现如何？')).toEqual({ kind: 'turn', speaker: 'Jen', text: '目前AI公司的商业表现如何？' });
    expect(parseLine('**Marc Andreessen：** 这是价值万亿美元的问题。')).toEqual({ kind: 'turn', speaker: 'Marc Andreessen', text: '这是价值万亿美元的问题。' });
    expect(parseLine('**Marc**: plain colon')).toMatchObject({ kind: 'turn', speaker: 'Marc' });
  });

  it('does not mistake inline bold for a speaker', () => {
    expect(parseLine('**单位成本**下降的速度超过了摩尔定律。')).toEqual({ kind: 'para', text: '**单位成本**下降的速度超过了摩尔定律。' });
  });

  it('reads lists, quotes and ignores fences and rules', () => {
    expect(parseLine('1. 中美关系的复杂性')).toEqual({ kind: 'item', ordered: true, text: '中美关系的复杂性' });
    expect(parseLine('- 要点')).toEqual({ kind: 'item', ordered: false, text: '要点' });
    expect(parseLine('> 导语')).toEqual({ kind: 'quote', text: '导语' });
    expect(parseLine('```markdown')).toEqual({ kind: 'blank' });
    expect(parseLine('---')).toEqual({ kind: 'blank' });
    expect(parseLine('   ')).toEqual({ kind: 'blank' });
  });
});

describe('splitChapters', () => {
  const article = [
    '# 标题',
    '> 导语',
    '',
    '## 第一章 [0:00]',
    '### 小节',
    '**Jen**：问题',
    '',
    '## 第二章 [9:11]',
    '**Marc**：回答',
  ].join('\n');

  it('splits on chapter headings and leaves the preamble out', () => {
    const chapters = splitChapters(article);
    expect(chapters.map((c) => [c.index, c.title, c.seconds])).toEqual([
      [0, '第一章', 0],
      [1, '第二章', 551],
    ]);
    expect(chapters[0].markdown).toBe('## 第一章 [0:00]\n### 小节\n**Jen**：问题');
    expect(chapters[1].markdown).toBe('## 第二章 [9:11]\n**Marc**：回答');
  });

  it('finds the title', () => {
    expect(articleTitle(article)).toBe('标题');
    expect(articleTitle('## 只有章节')).toBeUndefined();
  });

  it('has no chapters before the first heading', () => {
    expect(splitChapters('# 标题\n正文')).toEqual([]);
  });
});

describe('time helpers', () => {
  it('round-trips', () => {
    expect(toSeconds('1:08:44')).toBe(4124);
    expect(formatTime(4124)).toBe('1:08:44');
    expect(formatTime(551)).toBe('9:11');
    expect(formatTime(5)).toBe('0:05');
  });
});
