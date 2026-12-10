import { describe, expect, it } from 'vitest';
import { summarizeChapter } from '../src/article/summary';
import type { Gemini } from '../src/gemini';
import { splitChapters } from '../src/shared/markdown';

describe('summarizeChapter', () => {
  it("names the chapter's speakers for who, and fills items the model left empty", async () => {
    const chapters = splitChapters('# 标题\n\n## 第一章 [0:00]\n### 小节\n**Jen**：提问\n**Marc**：回答\n');
    let prompt = '';
    const gemini = {
      json: async (call: { prompt: string }) => {
        prompt = call.prompt;
        return { who: 'Marc', what: ' ' };
      },
    } as unknown as Gemini;
    const summary = await summarizeChapter(gemini, '# 视频信息', chapters, chapters[0]);
    expect(prompt).toContain('本章说话人：Jen、Marc');
    expect(summary).toMatchObject({ who: 'Marc', what: '本章未明确提及', how: '本章未明确提及' });
  });
});
