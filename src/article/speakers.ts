import type { Gemini } from '../gemini';

export interface Speaker {
  /** What the article calls this person: a first name ("Marc"), or 主持人 / 嘉宾 when no name is known. */
  label: string;
  /** 主持人, 嘉宾 or 提问者. */
  role: string;
  /** Full name when known ("Marc Andreessen"), for the lead paragraph. */
  fullName: string;
}

const SYSTEM = `你负责找出一期视频里实际发言的人，后续整理对话文章时统一用你给出的称呼。
- 依据：视频简介、开场介绍和对话中的直接称呼（如「Sarah, to your point」说明 Sarah 在场发言）。直接称呼最可靠。简介末尾的固定链接（如「Follow our host」）往往是频道每期都带的模板，提到的人要和字幕对得上才算。
- 只列真正发言的人，按发言多少排序；只是被提到、被引用的人不算。
- label：文章里对这个人的称呼。英文名只写名（写「Lisa」，不写「Lisa Chen」），中文名写全名；找不到名字时用「主持人」「嘉宾」。
- role：「主持人」「嘉宾」或「提问者」。
- fullName：能确定全名时写全名，否则和 label 相同。`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    speakers: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { label: { type: 'STRING' }, role: { type: 'STRING' }, fullName: { type: 'STRING' } },
        required: ['label', 'role', 'fullName'],
        propertyOrdering: ['label', 'role', 'fullName'],
      },
    },
  },
  required: ['speakers'],
};

/**
 * Settles who speaks before the article is written. Left to itself, the writer named the host by name
 * in one chapter and 主持人 or 提问者 in others; with a fixed cast, every model labels speakers the same
 * way throughout. Returns an empty list when unsure, and the writer then falls back to its own rules.
 */
export async function identifySpeakers(gemini: Gemini, context: string, signal?: AbortSignal): Promise<Speaker[]> {
  const raw = await gemini.json<{ speakers?: Partial<Speaker>[] }>({
    system: SYSTEM,
    prompt: context,
    schema: SCHEMA,
    temperature: 0,
    maxOutputTokens: 1024,
    signal,
  });
  return sanitizeSpeakers(raw.speakers);
}

/** The model's output is untrusted: keep at most 5 distinct, short labels. */
export function sanitizeSpeakers(raw: unknown): Speaker[] {
  if (!Array.isArray(raw)) return [];
  const text = (value: unknown, max: number) => (typeof value === 'string' ? value.replace(/[*\n]/g, '').trim().slice(0, max) : '');
  const speakers: Speaker[] = [];
  for (const item of raw) {
    const label = text(item?.label, 20);
    if (!label || speakers.some((s) => s.label === label)) continue;
    speakers.push({ label, role: text(item?.role, 10) || '嘉宾', fullName: text(item?.fullName, 40) || label });
  }
  return speakers.slice(0, 5);
}

/** The writer's instruction for a known cast, e.g. 「Jen（主持人）、Marc（嘉宾，Marc Andreessen）」. */
export function castLine(speakers: Speaker[]): string {
  const names = speakers
    .map(({ label, role, fullName }) => `${label}（${role}${fullName !== label ? `，${fullName}` : ''}）`)
    .join('、');
  return `本期发言的人已经根据简介和字幕确定：${names}。文中提到他们时（包括对话段落的说话人标注）一律用这里的称呼，从头到尾保持一致，不要改叫「主持人」「提问者」等别的称呼；导语里可以写全名。这份名单只规定称呼，不改变任务类型要求的文体。字幕里出现名单之外的人发言时，再按上面的规则判断。`;
}
