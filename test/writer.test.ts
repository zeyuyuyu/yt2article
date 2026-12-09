import { describe, expect, it } from 'vitest';
import { DEFAULT_SPEC } from '../src/article/requirements';
import { articleSystemPrompt, lengthPlan } from '../src/article/writer';

describe('lengthPlan', () => {
  it('plans the 81-minute demo video like the demo article', () => {
    expect(lengthPlan('dialogue', 81)).toEqual({ chars: 12200, chapters: 9, perChapter: 1400 });
  });

  it('stays within bounds for very short and very long videos', () => {
    expect(lengthPlan('summary', 3)).toMatchObject({ chars: 300, chapters: 2 });
    expect(lengthPlan('dialogue', 300)).toMatchObject({ chars: 30000, chapters: 10 });
  });
});

describe('articleSystemPrompt', () => {
  it('states a length plan only when the duration is known', () => {
    expect(articleSystemPrompt(DEFAULT_SPEC, true, 81)).toContain('分 9 章左右，每章约 1400 字');
    expect(articleSystemPrompt(DEFAULT_SPEC, false)).not.toContain('篇幅：');
  });

  it('tells an untimed transcript to leave timestamps out of chapter titles', () => {
    expect(articleSystemPrompt(DEFAULT_SPEC, false)).toContain('没有时间戳');
    expect(articleSystemPrompt(DEFAULT_SPEC, true)).not.toContain('没有时间戳');
  });
});
