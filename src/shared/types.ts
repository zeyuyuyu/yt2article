/** Types shared by the Worker API and the browser. */

export interface VideoMeta {
  videoId: string;
  title: string;
  author: string;
  lengthSeconds?: number;
  description?: string;
}

/** Where the transcript came from: bundled with the app, the KV cache, YouTube itself, or pasted by the user. */
export type TranscriptSource = 'builtin' | 'cache' | 'youtube' | 'pasted';

export const TASK_TYPES = {
  dialogue: '对话实录',
  article: '深度文章',
  summary: '要点摘要',
  notes: '学习笔记',
} as const;
export type TaskType = keyof typeof TASK_TYPES;

/** The user's free-text requirement, reduced to the four dimensions it is allowed to influence. */
export interface GenerationSpec {
  taskType: TaskType;
  style: string;
  audience: string;
  constraints: string[];
  /** Parts of the request that fell outside those dimensions and were dropped, shown back to the user. */
  ignored: string[];
}

export const FIVE_W_ONE_H = ['who', 'what', 'when', 'where', 'why', 'how'] as const;
export type FiveW1H = Record<(typeof FIVE_W_ONE_H)[number], string>;

export type ArticleStatus = 'streaming' | 'done' | 'failed' | 'stopped';

export interface ArticleSnapshot {
  id: string;
  video: VideoMeta;
  source: TranscriptSource;
  spec: GenerationSpec;
  markdown: string;
  status: ArticleStatus;
  error?: ApiErrorBody;
  model?: string;
  summaries: Record<number, FiveW1H>;
  createdAt: number;
}

export interface ApiErrorBody {
  code: string;
  message: string;
}

export type GenerateStage = 'transcript' | 'spec' | 'writing';

/** Events on the `POST /api/articles` stream, sent as SSE with `event: <type>`. */
export type StreamEvent =
  | { type: 'status'; stage: GenerateStage; message: string }
  | { type: 'meta'; id: string; video: VideoMeta; source: TranscriptSource; segments: number; timed: boolean; truncated: boolean }
  | { type: 'spec'; spec: GenerationSpec }
  | { type: 'delta'; text: string }
  | { type: 'done'; model: string; truncated: boolean }
  | { type: 'error'; error: ApiErrorBody };
