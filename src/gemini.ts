import { AppError } from './errors';
import { readSse } from './shared/sse';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

export interface GeminiCall {
  system: string;
  prompt: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** A response schema (OpenAPI subset). When set, the model replies with JSON matching it. */
  schema?: object;
  /** Reasoning before the answer, for Gemini 3. Defaults to `low`. */
  thinking?: 'minimal' | 'low';
  signal?: AbortSignal;
}

interface Part {
  text?: string;
  thought?: boolean;
}

interface GenerateResponse {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string; status?: string };
}

/** Statuses for which the next model in the list is worth trying: unknown model, over quota, overloaded. */
const TRY_NEXT_MODEL = new Set([404, 429, 500, 503]);
/**
 * Structured calls (requirement parsing, 5W1H) take 2–7 s, but free-tier latency swings: the same Lite
 * model was measured at 28 s an hour after answering in 3 s. A model that has not answered by then is
 * treated as unavailable and the next one is tried.
 */
const JSON_ATTEMPT_MS = 12_000;
/**
 * Free-tier demand spikes ("high demand" 503s) usually pass within seconds: a live run once found every
 * article model refusing at the same moment, and all answered again seconds later. When any model was
 * overloaded, the list gets a second round.
 */
const ROUNDS = 2;
const OVERLOAD_PAUSE_MS = 2_000;

export class Gemini {
  constructor(
    private readonly apiKey: string | undefined,
    private readonly models: string[],
    private readonly baseUrl = DEFAULT_BASE_URL,
  ) {}

  /**
   * `GEMINI_MODELS` writes articles. `GEMINI_LIGHT_MODELS` serves the short structured calls (requirement
   * parsing, 5W1H): on the free tier, Flash models allow 20 requests a day and Flash-Lite 500, so a page
   * of 5W1H clicks must not spend the article model's quota.
   * `GEMINI_BASE_URL` can point at a gateway such as Cloudflare AI Gateway (or a local stub in development).
   */
  static fromEnv(env: Env, role: 'article' | 'light' = 'article'): Gemini {
    const list = role === 'article' ? env.GEMINI_MODELS : env.GEMINI_LIGHT_MODELS;
    const models = list.split(',').map((model) => model.trim()).filter(Boolean);
    return new Gemini(env.GEMINI_API_KEY, models, env.GEMINI_BASE_URL || DEFAULT_BASE_URL);
  }

  /**
   * Streams the reply, calling `onText` for every piece of text as it arrives.
   * Model fallback only happens before the first token; after that, an error ends the stream.
   */
  async stream(call: GeminiCall, onText: (text: string) => Promise<void>): Promise<{ model: string; finishReason?: string }> {
    const { response, model } = await this.send('streamGenerateContent?alt=sse', call);
    let finishReason: string | undefined;
    for await (const message of readSse(response.body!)) {
      const chunk = JSON.parse(message.data) as GenerateResponse;
      const candidate = check(chunk);
      const text = textOf(candidate?.content?.parts);
      if (text) await onText(text);
      finishReason = candidate?.finishReason ?? finishReason;
    }
    checkFinish(finishReason);
    return { model, finishReason };
  }

  async json<T>(call: GeminiCall & { schema: object }): Promise<T> {
    const { response } = await this.send('generateContent', call, JSON_ATTEMPT_MS);
    const candidate = check((await response.json()) as GenerateResponse);
    checkFinish(candidate?.finishReason);
    try {
      return JSON.parse(textOf(candidate?.content?.parts)) as T;
    } catch {
      throw new AppError('GEMINI_FAILED', 'Gemini 返回的结构化结果无法解析，请重试。', 502);
    }
  }

  /** Tries the models in order, and the whole list once more after a pause if any of them was overloaded. */
  private async send(method: string, call: GeminiCall, attemptMs?: number): Promise<{ response: Response; model: string }> {
    if (!this.apiKey) throw new AppError('GEMINI_CONFIG', '服务端尚未配置 GEMINI_API_KEY。', 500);
    let lastError: AppError | undefined;
    for (let round = 1; round <= ROUNDS; round++) {
      if (round > 1) {
        await new Promise((resolve) => setTimeout(resolve, OVERLOAD_PAUSE_MS));
        call.signal?.throwIfAborted();
      }
      let overloaded = false;
      for (const model of this.models) {
        const response = await this.post(this.apiKey, model, method, call, attemptMs);
        if (response?.ok) return { response, model };
        if (!response) {
          lastError = new AppError('GEMINI_UNAVAILABLE', 'Gemini 响应太慢，请稍后重试。', 504);
          console.warn(`gemini ${model} gave no answer within ${attemptMs} ms`);
          continue;
        }
        lastError = toError(response.status, await response.text());
        console.warn(`gemini ${model} failed with ${response.status}`, lastError.message);
        if (!TRY_NEXT_MODEL.has(response.status)) throw lastError;
        if (response.status >= 500) overloaded = true;
      }
      if (!overloaded) break;
    }
    throw lastError ?? new AppError('GEMINI_CONFIG', '没有配置可用的 Gemini 模型。', 500);
  }

  /**
   * One request to one model. `attemptMs` bounds the wait for response headers (for generateContent, the
   * whole answer); missing it returns undefined, while the caller's own abort throws.
   */
  private async post(apiKey: string, model: string, method: string, call: GeminiCall, attemptMs?: number): Promise<Response | undefined> {
    const attempt = new AbortController();
    const timer = attemptMs ? setTimeout(() => attempt.abort(), attemptMs) : null;
    try {
      return await fetch(`${this.baseUrl}/models/${model}:${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(requestBody(model, call)),
        signal: call.signal ? AbortSignal.any([call.signal, attempt.signal]) : attempt.signal,
      });
    } catch (error) {
      if (!attempt.signal.aborted || call.signal?.aborted) throw error;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

function requestBody(model: string, call: GeminiCall) {
  return {
    systemInstruction: { parts: [{ text: call.system }] },
    contents: [{ role: 'user', parts: [{ text: call.prompt }] }],
    generationConfig: {
      temperature: call.temperature ?? 0.6,
      maxOutputTokens: call.maxOutputTokens ?? 8192,
      thinkingConfig: thinkingFor(model, call.thinking),
      ...(call.schema && { responseMimeType: 'application/json', responseSchema: call.schema }),
    },
  };
}

/**
 * Keeps reasoning short: these are reformatting and summarising tasks rather than puzzles.
 * Gemini 3 takes a level; 2.5 Flash takes a budget (0 = off).
 */
function thinkingFor(model: string, level: GeminiCall['thinking'] = 'low'): object | undefined {
  if (model.startsWith('gemini-3')) return { thinkingLevel: level };
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  return undefined;
}

function textOf(parts: Part[] | undefined): string {
  return (parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? '').join('');
}

function check(chunk: GenerateResponse) {
  if (chunk.error) throw toError(chunk.error.code ?? 500, JSON.stringify(chunk));
  if (chunk.promptFeedback?.blockReason) {
    throw new AppError('GEMINI_BLOCKED', `Gemini 拒绝处理这段内容（${chunk.promptFeedback.blockReason}）。`, 422);
  }
  return chunk.candidates?.[0];
}

function checkFinish(reason: string | undefined): void {
  if (!reason || reason === 'STOP' || reason === 'MAX_TOKENS') return;
  throw new AppError('GEMINI_BLOCKED', `Gemini 中途停止了生成（${reason}），已生成的部分保留在页面上。`, 422);
}

function toError(status: number, body: string): AppError {
  if (status === 429) return new AppError('GEMINI_QUOTA', 'Gemini 免费额度暂时用完了（每分钟/每日限额），请稍后再试。', 429);
  if (status === 401 || status === 403 || (status === 400 && /API key/i.test(body))) {
    return new AppError('GEMINI_CONFIG', '服务端的 Gemini API Key 无效或无权限。', 500);
  }
  if (status === 404) return new AppError('GEMINI_CONFIG', '配置的 Gemini 模型不存在或已下线。', 500);
  if (status >= 500) return new AppError('GEMINI_UNAVAILABLE', 'Gemini 服务暂时繁忙，请稍后重试。', 503);
  return new AppError('GEMINI_FAILED', `Gemini 请求失败（HTTP ${status}）。`, 502);
}
