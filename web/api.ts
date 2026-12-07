import { readSse } from '../src/shared/sse';
import type { ApiErrorBody, ArticleSnapshot, FiveW1H, StreamEvent } from '../src/shared/types';

export class ApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface GenerateRequest {
  url: string;
  requirement?: string;
  transcript?: string;
}

/** Starts a generation and yields its events as they stream in. */
export async function* generate(request: GenerateRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
  const response = await fetch('/api/articles', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok || !response.body) throw await toError(response);
  for await (const message of readSse(response.body)) yield JSON.parse(message.data) as StreamEvent;
}

export async function getArticle(id: string): Promise<ArticleSnapshot> {
  return call(`/api/articles/${id}`);
}

/** Only the article id and chapter index are sent; the server summarises from the context it saved. */
export async function getSummary(id: string, index: number): Promise<FiveW1H> {
  return call(`/api/articles/${id}/chapters/${index}/5w1h`, { method: 'POST' });
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw await toError(response);
  return response.json() as Promise<T>;
}

async function toError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => undefined)) as { error?: ApiErrorBody } | undefined;
  return new ApiError(body?.error?.code ?? 'HTTP_ERROR', body?.error?.message ?? `请求失败（HTTP ${response.status}）`);
}
