import { describe, expect, it } from 'vitest';
import { DEFAULT_SPEC } from '../src/article/requirements';
import { sanitizeSpeakers } from '../src/article/speakers';
import { articleInstruction, articleSystemPrompt, lengthPlan } from '../src/article/writer';

describe('lengthPlan', () => {
  it('plans the 81-minute demo video like the demo article', () => {
    expect(lengthPlan('dialogue', 81)).toEqual({ chars: 9700, chapters: 9, perChapter: 1100 });
  });

  it('stays within bounds for very short and very long videos', () => {
    expect(lengthPlan('summary', 3)).toMatchObject({ chars: 300, chapters: 2 });
    expect(lengthPlan('dialogue', 300)).toMatchObject({ chars: 30000, chapters: 10 });
  });
});

describe('articleSystemPrompt', () => {
  it('states a length plan only when the duration is known', () => {
    expect(articleSystemPrompt(DEFAULT_SPEC, { timed: true, minutes: 81 })).toContain('分 9 章左右，每章 2 到 4 个小节、约 1100 字');
    expect(articleSystemPrompt(DEFAULT_SPEC, { timed: false })).not.toContain('篇幅：');
  });

  it('tells an untimed transcript to leave timestamps out of chapter titles', () => {
    expect(articleSystemPrompt(DEFAULT_SPEC, { timed: false })).toContain('没有时间戳');
    expect(articleSystemPrompt(DEFAULT_SPEC, { timed: true })).not.toContain('没有时间戳');
  });

  it('fixes the cast when the speakers are known', () => {
    const speakers = sanitizeSpeakers([{ label: 'Jen', role: '主持人', fullName: 'Jen' }, { label: 'Marc', role: '嘉宾', fullName: 'Marc Andreessen' }]);
    const prompt = articleSystemPrompt(DEFAULT_SPEC, { timed: true, speakers });
    expect(prompt).toContain('Jen（主持人）、Marc（嘉宾，Marc Andreessen）');
    expect(articleSystemPrompt(DEFAULT_SPEC, { timed: true })).not.toContain('本期说话人');
  });
});

describe('sanitizeSpeakers', () => {
  it('keeps distinct, short labels and fills missing fields', () => {
    expect(sanitizeSpeakers([{ label: ' **Marc** ' }, { label: 'Marc' }, { label: '' }, null, { label: 'Jen', role: '主持人' }])).toEqual([
      { label: 'Marc', role: '嘉宾', fullName: 'Marc' },
      { label: 'Jen', role: '主持人', fullName: 'Jen' },
    ]);
    expect(sanitizeSpeakers('nonsense')).toEqual([]);
  });
});

describe('articleInstruction', () => {
  it('repeats the length plan last, unless the user set constraints', () => {
    expect(articleInstruction(DEFAULT_SPEC, 81)).toContain('分 9 章左右，每章约 1100 字，全文约 9700 字');
    expect(articleInstruction({ ...DEFAULT_SPEC, constraints: ['不超过 3000 字'] }, 81)).toContain('约束条件优先');
    expect(articleInstruction(DEFAULT_SPEC)).not.toContain('字，');
  });
});
