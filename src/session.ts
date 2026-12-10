import { DurableObject } from 'cloudflare:workers';
import { videoContext } from './article/context';
import { DEFAULT_SPEC, parseRequirement } from './article/requirements';
import { identifySpeakers } from './article/speakers';
import { SUMMARY_VERSION, summarizeChapter } from './article/summary';
import { articleInstruction, articleSystemPrompt } from './article/writer';
import { AppError, attempt, toAppError, type Result } from './errors';
import { Gemini } from './gemini';
import { parseLine, splitChapters } from './shared/markdown';
import { encodeSse } from './shared/sse';
import type { ApiErrorBody, ArticleSnapshot, ArticleStatus, FiveW1H, GenerationSpec, StreamEvent, TranscriptSource, VideoMeta } from './shared/types';
import { loadTranscript, pastedTranscript, transcriptToPrompt } from './youtube/transcript';

export interface GenerateInput {
  id: string;
  videoId: string;
  requirement?: string;
  /** A transcript the user pasted, used instead of fetching one. */
  transcript?: string;
}

interface Meta {
  id: string;
  createdAt: number;
  video: VideoMeta;
  source: TranscriptSource;
  spec: GenerationSpec;
}

interface State {
  status: ArticleStatus;
  model?: string;
  error?: ApiErrorBody;
}

/** Articles and their saved context are deleted after this long. */
const RETENTION_MS = 30 * 24 * 3600 * 1000;
const MAX_OUTPUT_TOKENS = 32_768;
const SUMMARY_KEY = `summary:v${SUMMARY_VERSION}:`;
/** Shown in place of the parsed requirement when parsing failed, so the user knows it was not applied. */
const UNPARSED_SPEC: GenerationSpec = { ...DEFAULT_SPEC, ignored: ['Gemini 暂时繁忙，没能解析生成要求，本文按默认方式生成'] };

/**
 * One instance per generated article. It holds everything the article was generated from (video
 * details, transcript, parsed requirement) plus the article itself, so a chapter's 5W1H can be
 * produced from server-side context: the browser sends only the article id and a chapter index.
 *
 * Generation runs here too, which keeps the transcript and the article in one strongly consistent
 * place and lets a chapter be saved before the browser can ask about it.
 */
export class ArticleSession extends DurableObject<Env> {
  /** Whether this instance is generating. Lost on eviction, which is how an interrupted generation is detected. */
  private generating = false;
  /** In-flight 5W1H requests, so a double click costs one Gemini call. */
  private readonly summaries = new Map<number, Promise<FiveW1H>>();

  async generate(input: GenerateInput): Promise<ReadableStream<Uint8Array>> {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    this.generating = true;
    void this.run(input, writable.getWriter()).finally(() => (this.generating = false));
    return readable;
  }

  async snapshot(): Promise<Result<ArticleSnapshot>> {
    return attempt(async () => {
      const { meta, article, state } = await this.load();
      const summaries: Record<number, FiveW1H> = {};
      for (const [key, summary] of await this.ctx.storage.list<FiveW1H>({ prefix: SUMMARY_KEY })) {
        summaries[Number(key.slice(SUMMARY_KEY.length))] = summary;
      }
      return { ...meta, markdown: article, status: state.status, error: state.error, model: state.model, summaries };
    });
  }

  async summarize(index: number): Promise<Result<FiveW1H>> {
    return attempt(async () => {
      const cached = await this.ctx.storage.get<FiveW1H>(`${SUMMARY_KEY}${index}`);
      if (cached) return cached;

      const { article, state, context } = await this.load();
      const chapters = splitChapters(article);
      const chapter = chapters[index];
      if (!chapter) throw new AppError('NOT_FOUND', '这一章不存在。', 404);
      if (index === chapters.length - 1 && state.status !== 'done') {
        const message = state.status === 'streaming' ? '这一章还在生成，写完后就能查看 5W1H。' : '这一章没有生成完整，无法总结。';
        throw new AppError('CHAPTER_NOT_READY', message, 409);
      }

      let pending = this.summaries.get(index);
      if (!pending) {
        pending = summarizeChapter(Gemini.fromEnv(this.env, 'light'), context, chapters, chapter)
          .then(async (summary) => {
            await this.ctx.storage.put(`${SUMMARY_KEY}${index}`, summary);
            return summary;
          })
          .finally(() => this.summaries.delete(index));
        this.summaries.set(index, pending);
      }
      return pending;
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private async load() {
    const stored = await this.ctx.storage.get<unknown>(['meta', 'article', 'state', 'context']);
    const meta = stored.get('meta') as Meta | undefined;
    if (!meta) throw new AppError('NOT_FOUND', '文章不存在或已过期。', 404);
    let state = stored.get('state') as State;
    if (state.status === 'streaming' && !this.generating) {
      state = { status: 'failed', error: { code: 'INTERRUPTED', message: '生成过程被中断了，请重新生成。' } };
    }
    return { meta, state, article: (stored.get('article') as string) ?? '', context: stored.get('context') as string };
  }

  private async run(input: GenerateInput, writer: WritableStreamDefaultWriter<Uint8Array>): Promise<void> {
    const storage = this.ctx.storage;
    const encoder = new TextEncoder();
    // When the browser stops reading (Stop button, closed tab), stop paying for tokens.
    const abort = new AbortController();
    writer.closed.catch(() => abort.abort());
    const emit = async (event: StreamEvent) => {
      try {
        await writer.write(encoder.encode(encodeSse(event.type, event)));
      } catch (error) {
        abort.abort();
        throw error;
      }
    };

    let saved = false;
    let article = '';
    const save = (state: State) => storage.put({ article, state });

    try {
      await emit({ type: 'status', stage: 'transcript', message: '正在获取字幕…' });
      const { transcript, source } = input.transcript
        ? { transcript: await pastedTranscript(input.videoId, input.transcript), source: 'pasted' as const }
        : await loadTranscript(input.videoId, this.env);
      const { text, truncated } = transcriptToPrompt(transcript);
      const context = videoContext(transcript.video, text, transcript.timed, truncated);
      const { video } = transcript;
      // Saved before the browser learns the id, so the permalink it switches to always exists.
      const meta: Meta = { id: input.id, createdAt: Date.now(), video, source, spec: DEFAULT_SPEC };
      await storage.put({ meta, context, article, state: { status: 'streaming' } satisfies State });
      await storage.setAlarm(Date.now() + RETENTION_MS);
      saved = true;
      await emit({ type: 'meta', id: input.id, video, source, segments: transcript.segments.length, timed: transcript.timed, truncated });

      // Two short structured calls, in parallel: the requirement's four dimensions, and who is speaking.
      // Neither is worth losing the article over; a failure falls back to the defaults.
      const orElse = <T>(fallback: T, what: string) => (error: unknown): T => {
        if (abort.signal.aborted) throw error;
        console.warn(`${what} failed, writing without it:`, toAppError(error).body.message);
        return fallback;
      };
      await emit({ type: 'status', stage: 'spec', message: input.requirement ? '正在理解生成要求，识别说话人…' : '正在识别说话人…' });
      const light = Gemini.fromEnv(this.env, 'light');
      const [spec, speakers] = await Promise.all([
        input.requirement
          ? parseRequirement(light, input.requirement, abort.signal).catch(orElse(UNPARSED_SPEC, 'requirement parsing'))
          : DEFAULT_SPEC,
        identifySpeakers(light, context, abort.signal).catch(orElse([], 'speaker identification')),
      ]);
      if (spec !== DEFAULT_SPEC) await storage.put('meta', { ...meta, spec });
      await emit({ type: 'spec', spec });

      await emit({ type: 'status', stage: 'writing', message: '正在撰写文章…' });
      let scanned = 0;
      const seconds = video.lengthSeconds ?? (transcript.timed ? transcript.segments.at(-1)?.start : undefined);
      const minutes = seconds && seconds / 60;
      const system = articleSystemPrompt(spec, { timed: transcript.timed, minutes, speakers });
      // Minimal reasoning: given a firm length, Gemini 3 Flash otherwise drafted the whole article in its
      // hidden thoughts and sent nothing for 40-100 s, then all of it at once.
      const call = {
        system,
        prompt: context + articleInstruction(spec, minutes),
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        thinking: 'minimal' as const,
        signal: abort.signal,
      };
      const { model, finishReason } = await Gemini.fromEnv(this.env).stream(call, async (delta) => {
        article += delta;
        // A complete chapter heading means the chapter before it is final. Save before forwarding the
        // heading: by the time the browser enables that chapter's 5W1H button, the server has its text.
        const lineEnd = article.lastIndexOf('\n');
        if (lineEnd > scanned) {
          const lines = article.slice(scanned, lineEnd).split('\n');
          scanned = lineEnd;
          if (lines.some((line) => parseLine(line).kind === 'chapter')) await save({ status: 'streaming' });
        }
        await emit({ type: 'delta', text: delta });
      });

      await save({ status: 'done', model });
      await emit({ type: 'done', model, truncated: finishReason === 'MAX_TOKENS' });
    } catch (error) {
      // The reader went away (Stop, or the tab closed): not a failure, so keep the text and log nothing.
      if (abort.signal.aborted) {
        if (saved) await save({ status: 'stopped' }).catch(() => {});
        return;
      }
      const { body } = toAppError(error);
      if (saved) await save({ status: 'failed', error: body }).catch(() => {});
      await emit({ type: 'error', error: body }).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  }
}
