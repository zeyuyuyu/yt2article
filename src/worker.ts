import { AppError, toAppError, type Result } from './errors';
import type { ArticleSession, GenerateInput } from './session';
import { parseVideoId } from './youtube/url';

export { ArticleSession } from './session';

type Handler = (request: Request, env: Env, params: string[]) => Promise<Response>;

const ARTICLE_ID = '([0-9a-z]{16})';
const ROUTES: [method: string, path: RegExp, handler: Handler][] = [
  ['POST', /^\/api\/articles$/, createArticle],
  ['GET', new RegExp(`^/api/articles/${ARTICLE_ID}$`), getArticle],
  ['POST', new RegExp(`^/api/articles/${ARTICLE_ID}/chapters/(\\d{1,3})/5w1h$`), summarizeChapter],
];

/** Only `/api/*` reaches the Worker; everything else is served from `public/` (see wrangler.jsonc). */
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      const matches = ROUTES.filter(([, path]) => path.test(pathname));
      const route = matches.find(([method]) => method === request.method);
      if (route) return await route[2](request, env, route[1].exec(pathname)!.slice(1));
      throw matches.length ? new AppError('METHOD_NOT_ALLOWED', '不支持这个请求方法。', 405) : new AppError('NOT_FOUND', '接口不存在。', 404);
    } catch (error) {
      const { body, status } = toAppError(error);
      return Response.json({ error: body }, { status });
    }
  },
} satisfies ExportedHandler<Env>;

/** Starts a generation and streams it back as Server-Sent Events (see `StreamEvent`). */
async function createArticle(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const videoId = typeof body.url === 'string' ? parseVideoId(body.url) : undefined;
  if (!videoId) throw new AppError('INVALID_INPUT', '请输入有效的 YouTube 视频链接。', 400);
  const input: GenerateInput = {
    id: newArticleId(),
    videoId,
    requirement: optionalText(body.requirement, 500, '生成要求'),
    transcript: optionalText(body.transcript, 400_000, '粘贴的字幕'),
  };
  await rateLimit(env.GENERATE_LIMIT, request, '生成得太频繁了，请一分钟后再试。');

  const stream = await article(env, input.id).generate(input);
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function getArticle(_request: Request, env: Env, [id]: string[]): Promise<Response> {
  return respond(await article(env, id).snapshot());
}

/** The body carries nothing: the chapter is looked up in the article the server saved. */
async function summarizeChapter(request: Request, env: Env, [id, index]: string[]): Promise<Response> {
  await rateLimit(env.SUMMARY_LIMIT, request, '请求太频繁了，请稍后再试。');
  return respond(await article(env, id).summarize(Number(index)));
}

function article(env: Env, id: string) {
  const namespace = env.ARTICLES as DurableObjectNamespace<ArticleSession>;
  return namespace.get(namespace.idFromName(id));
}

function respond<T>(result: Result<T>): Response {
  return result.ok ? Response.json(result.value) : Response.json({ error: result.error }, { status: result.status });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === 'object') return body as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new AppError('INVALID_INPUT', '请求格式不正确。', 400);
}

function optionalText(value: unknown, maxLength: number, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new AppError('INVALID_INPUT', `${label}格式不正确。`, 400);
  const text = value.trim();
  if (text.length > maxLength) throw new AppError('INVALID_INPUT', `${label}太长了（最多 ${maxLength.toLocaleString()} 字）。`, 400);
  return text || undefined;
}

async function rateLimit(limiter: RateLimit, request: Request, message: string): Promise<void> {
  const key = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const { success } = await limiter.limit({ key });
  if (!success) throw new AppError('RATE_LIMITED', message, 429);
}

function newArticleId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => alphabet[byte % 36]).join('');
}
