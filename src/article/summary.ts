import type { Gemini } from '../gemini';
import type { Chapter } from '../shared/markdown';
import { FIVE_W_ONE_H, type FiveW1H } from '../shared/types';

const SYSTEM = `你是一名中文编辑，为文章的某一章节写「5W1H」总结。
- 先通读整期视频字幕了解全局背景，再只总结指定章节讨论的内容。
- 每一项用一到两句简洁的中文，不超过 60 个字。信息必须来自字幕或章节内容，不得编造；某一项确实没有涉及时，写「本章未明确提及」，不要硬凑。
- who：本章观点的主要发言人，称呼与章节正文完全一致（正文写「Marc」就写「Marc」，不加头衔和介绍）；只有当本章讨论的核心对象是特定的人或机构时，才在后面补上，不要罗列。
- what：本章讨论的核心事件、话题或观点。
- when：时间背景，如具体时间、时期或时间范围。
- where：地点，或讨论涉及的市场、领域、场景。
- why：原因、动机，或这件事为什么重要。
- how：方式、机制、路径或解决办法。`;

const SCHEMA = {
  type: 'OBJECT',
  properties: Object.fromEntries(FIVE_W_ONE_H.map((key) => [key, { type: 'STRING' }])),
  required: [...FIVE_W_ONE_H],
  propertyOrdering: [...FIVE_W_ONE_H],
};

/**
 * Summarises one chapter. The prompt starts with the same video context as the article (whole
 * transcript), then the table of contents for orientation, then the chapter itself.
 */
export async function summarizeChapter(gemini: Gemini, context: string, chapters: Chapter[], chapter: Chapter): Promise<FiveW1H> {
  const toc = chapters.map((c) => `${c.index + 1}. ${c.title}`).join('\n');
  const raw = await gemini.json<Partial<FiveW1H>>({
    system: SYSTEM,
    prompt: `${context}\n\n# 文章目录\n${toc}\n\n# 需要总结的章节（第 ${chapter.index + 1} 章）\n${chapter.markdown}`,
    schema: SCHEMA,
    temperature: 0.2,
    maxOutputTokens: 2048,
  });
  return Object.fromEntries(
    FIVE_W_ONE_H.map((key) => [key, typeof raw[key] === 'string' && raw[key].trim() ? raw[key].trim().slice(0, 200) : '本章未明确提及']),
  ) as FiveW1H;
}
