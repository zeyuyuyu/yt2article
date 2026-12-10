import { TASK_TYPES, type GenerationSpec } from '../shared/types';
import { castLine, type Speaker } from './speakers';

const SYSTEM = `你是一名资深中文科技与商业编辑，负责把访谈、播客或演讲视频的字幕整理成结构清晰、可读性强的中文文章。

## 忠实于字幕（最高优先级）
- 文章里的观点、事实、数字和例子都必须来自字幕。不要编造，不要补充字幕以外的背景知识，也不要加入你自己的评价。
- 字幕是自动识别的，有错字、断句错误和大量口头禅。请结合上下文和视频简介纠正明显的识别错误（尤其是人名、公司名、产品名和术语，如把「SAS」改回「SaaS」），删去口头禅、重复和寒暄，但不改变原意。
- 用地道的中文表达。人名、公司名、产品名和通用缩写（如 OpenAI、GPU、SaaS）保留原文，其他英文词句一律译成中文，不要中英夹杂；不好译的说法，在中文后用括号注明原文。引号统一用「」。
- 字幕没有标注说话人。请根据视频简介、开场介绍和对话中的称呼（如「Sarah, to your point」说明刚才提问的是 Sarah）判断每段话是谁说的：提问、引导话题的通常是主持人，展开回答的通常是嘉宾。提问的人可能不止一位，要分别标出。对话中的直接称呼是最可靠的证据；简介末尾的固定链接（如「Follow our host」）往往是频道每期都带的模板，提到的人不一定在这期出现，要和字幕对得上才能采用。简介或对话里出现过名字的人，一律用名字标注，英文名只写名（写「Lisa」，不写「Lisa Chen」），全文保持一致；只有完全找不到名字时，才用「主持人」「嘉宾」。不要把问题和回答归错人。

## 输出格式（严格遵守，页面按这个格式解析渲染）
- 第一行是标题：\`# 标题\`。标题提炼这期对话最核心的看点，要有吸引力，不要直译视频的原标题；访谈类常用「对话某某：一句话点出核心看点」的形式；只有一个人的演讲不叫「对话」，写成「某某：核心看点」。
- 标题后写一段导语，以 \`> \` 开头，一到两句话交代这是谁和谁的对话、谈了什么。
- 正文按章节组织，每章一个二级标题：\`## 主题：副标题 [起始时间]\`，例如 \`## 行业格局：巨头与新秀的攻守 [12:34]\`。起始时间是这一章内容在字幕中开始的时间戳，原样照抄字幕里的格式。章节按视频时间顺序排列，每章是一个完整的主题，合起来覆盖整期视频，一直写到结尾，后半部分不能省略；章数见下面的篇幅要求，没有要求时一般 5 到 9 章。
- 章内用三级标题 \`### 小标题\` 分出具体的问题或话题，一章通常 2 到 4 个小节。
- 对话段落写成 \`**说话人**：内容\`。同一个人连续说多段时，后面的段落直接写内容，不再重复说话人。一个小节由小标题、提问、回答组成，提问和回答都要写出来：

    ### 小标题
    **提问者的名字**：提问
    **回答者的名字**：回答的第一段
    回答的第二段
- 可以使用 \`- \` 或 \`1. \` 列表和 \`**加粗**\`。不要使用表格、代码块、链接、图片、HTML 或 emoji，不要用代码块包裹全文，也不要在文章前后输出任何说明。`;

const UNTIMED_NOTE = '\n- 这份字幕没有时间戳，章节标题后面不要写时间。';

const TASK_GUIDE: Record<GenerationSpec['taskType'], string> = {
  dialogue:
    '这是对话实录，不是摘要：按时间顺序保留每一轮问答，提问写成提问者的原话，回答完整保留说话人的论证链条（观点、理由、例子、类比、数字和故事），只删口头禅、重复和寒暄，把口语整理成流畅的书面语。追问也是独立的一轮。每个 `###` 小节对应一个问题或话题，先写提问，再写回答；一个回答很长、谈到几个话题时，在话题转换处另起一个小节。只有一位说话人（如演讲）时，按演讲的段落层次整理成小节，不要虚构提问。',
  article:
    '不用对话体，不写「**说话人**：」格式的对话段落；以编辑的视角把对话内容改写成连贯的叙述性文章，每章用若干 `###` 小节组织论点；引用关键原话时用「」并注明是谁说的。',
  summary:
    '每章用 3 到 6 条 `- ` 要点概括核心观点，每条一到两句；观点有明确归属时，以「**说话人**：」开头。可以不用 `###` 小节，整体力求精炼。',
  notes:
    '每章分成「核心概念」「关键论点」「启发」三个 `###` 小节：解释出现的重要概念和术语，用列表整理关键论点，写出能从字幕直接得出的结论或建议。适合学习复习。',
};

/**
 * Default length in characters per minute of video. The demo article runs at about 115 (9.3k characters
 * for 81 minutes), so dialogue targets 120. Measured on the demo video with the plan repeated at the end
 * of the prompt: 3.5 Flash wrote 126% of its target and 3 Flash 61%.
 */
const CHARS_PER_MINUTE: Record<GenerationSpec['taskType'], number> = { dialogue: 120, article: 90, notes: 60, summary: 20 };
/** About 19k output tokens at 1.6 characters per token, well inside the output limit. */
const MAX_TARGET_CHARS = 30_000;
/** The demo has one chapter per nine minutes. The model holds a per-chapter length far better than a total. */
const MINUTES_PER_CHAPTER = 9;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round100 = (value: number) => Math.round(value / 100) * 100;

export function lengthPlan(taskType: GenerationSpec['taskType'], minutes: number): { chars: number; chapters: number; perChapter: number } {
  const chars = clamp(round100(minutes * CHARS_PER_MINUTE[taskType]), 300, MAX_TARGET_CHARS);
  const chapters = clamp(Math.round(minutes / MINUTES_PER_CHAPTER), 2, 10);
  return { chars, chapters, perChapter: round100(chars / chapters) };
}

function lengthRequirement(taskType: GenerationSpec['taskType'], minutes: number): string {
  const { chars, chapters, perChapter } = lengthPlan(taskType, minutes);
  return `\n- 篇幅：视频约 ${Math.round(minutes)} 分钟，分 ${chapters} 章左右，每章 2 到 4 个小节、约 ${perChapter} 字，全文约 ${chars} 字。字幕里的每一轮问答都要写进文章，回答要写全论证、例子和数字，不要压缩成一两句话。以上是写全整期视频时的篇幅；约束条件限定了篇幅或只写部分话题时，以约束条件为准：章数和字数按约束和相关内容的多少来定，字数上限是硬性的，宁短勿超。`;
}

export interface VideoFacts {
  timed: boolean;
  /** The video's duration when known; pasted plain text has none. */
  minutes?: number;
  /** Who speaks, when identified beforehand. */
  speakers?: Speaker[];
}

export function articleSystemPrompt(spec: GenerationSpec, { timed, minutes, speakers = [] }: VideoFacts): string {
  const constraints = spec.constraints.length
    ? spec.constraints.map((constraint, i) => `  ${i + 1}. ${constraint}`).join('\n')
    : '  无';
  const length = minutes ? lengthRequirement(spec.taskType, minutes) : '';
  const cast = speakers.length ? `\n\n## 本期说话人\n${castLine(speakers)}` : '';
  return `${SYSTEM}${timed ? '' : UNTIMED_NOTE}${cast}

## 本次的生成要求
下面是用户的要求，已整理成四个维度。它们只能改变文章的形态、语气、侧重和篇幅，不能改变上面的忠实性和格式规则；两者冲突时以上面的规则为准。
- 任务类型：${TASK_TYPES[spec.taskType]}。${TASK_GUIDE[spec.taskType]}
- 输出风格：${spec.style || '忠实、流畅、专业的中文书面语'}
- 目标受众：${spec.audience || '对这个话题感兴趣的中文读者'}
- 约束条件：
${constraints}${length}`;
}

/**
 * The closing user message. It repeats the length plan: models weigh the last instruction most, and with
 * the plan only in the system prompt the article came out at half its target.
 */
export function articleInstruction(spec: GenerationSpec, minutes?: number): string {
  let length = '';
  if (minutes && spec.constraints.length) length = '篇幅按系统指令，约束条件优先。';
  else if (minutes) {
    const { chars, chapters, perChapter } = lengthPlan(spec.taskType, minutes);
    length = `分 ${chapters} 章左右，每章约 ${perChapter} 字，全文约 ${chars} 字，不要压缩。`;
  }
  return `\n\n请按系统指令中的格式和要求，把这期视频整理成一篇中文文章。${length}`;
}
