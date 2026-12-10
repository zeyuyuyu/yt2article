import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeSpec } from '../src/article/requirements';
import { Gemini } from '../src/gemini';

function sse(...chunks: object[]): Response {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

const text = (t: string, finishReason?: string) => ({ candidates: [{ content: { parts: [{ text: t }] }, finishReason }] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Gemini.stream', () => {
  it('streams text, skipping thought parts', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      sse({ candidates: [{ content: { parts: [{ text: 'plan', thought: true }] } }] }, text('# 标'), text('题\n', 'STOP')),
    );
    vi.stubGlobal('fetch', fetchMock);
    const received: string[] = [];
    const result = await new Gemini('key', ['m1']).stream({ system: 's', prompt: 'p' }, async (t) => void received.push(t));
    expect(received).toEqual(['# 标', '题\n']);
    expect(result).toEqual({ model: 'm1', finishReason: 'STOP' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/m1:streamGenerateContent?alt=sse');
  });

  it('sets the reasoning level for Gemini 3 models', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => sse(text('ok', 'STOP')));
    vi.stubGlobal('fetch', fetchMock);
    await new Gemini('key', ['gemini-3-flash-preview']).stream({ system: 's', prompt: 'p', thinking: 'minimal' }, async () => {});
    await new Gemini('key', ['gemini-3-flash-preview']).stream({ system: 's', prompt: 'p' }, async () => {});
    const levels = fetchMock.mock.calls.map(([, init]) => JSON.parse(init!.body as string).generationConfig.thinkingConfig.thinkingLevel);
    expect(levels).toEqual(['minimal', 'low']);
  });

  it('falls back to the next model when one is over quota', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":{"code":429}}', { status: 429 }))
      .mockResolvedValueOnce(sse(text('ok', 'STOP')));
    vi.stubGlobal('fetch', fetchMock);
    const result = await new Gemini('key', ['m1', 'm2']).stream({ system: 's', prompt: 'p' }, async () => {});
    expect(result.model).toBe('m2');
  });

  it('gives the list a second round when every model was overloaded', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(sse(text('ok', 'STOP')));
    vi.stubGlobal('fetch', fetchMock);
    const result = new Gemini('key', ['m1', 'm2']).stream({ system: 's', prompt: 'p' }, async () => {});
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await result).model).toBe('m1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not repeat the list for a lack of quota', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => new Response('{}', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new Gemini('key', ['m1', 'm2']).stream({ system: 's', prompt: 'p' }, async () => {})).rejects.toMatchObject({ code: 'GEMINI_QUOTA' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not fall back on a bad API key', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":{"message":"API key not valid"}}', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(new Gemini('bad', ['m1', 'm2']).stream({ system: 's', prompt: 'p' }, async () => {})).rejects.toMatchObject({ code: 'GEMINI_CONFIG' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a safety stop after partial output', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(text('部分'), text('', 'SAFETY'))));
    await expect(new Gemini('key', ['m1']).stream({ system: 's', prompt: 'p' }, async () => {})).rejects.toMatchObject({ code: 'GEMINI_BLOCKED' });
  });

  it('refuses to run without a key', async () => {
    await expect(new Gemini(undefined, ['m1']).stream({ system: 's', prompt: 'p' }, async () => {})).rejects.toMatchObject({ code: 'GEMINI_CONFIG' });
  });
});

describe('Gemini.json', () => {
  it('parses the structured reply and sends the schema', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(text('{"who":"Marc"}', 'STOP')));
    vi.stubGlobal('fetch', fetchMock);
    const schema = { type: 'OBJECT' };
    expect(await new Gemini('key', ['m1']).json({ system: 's', prompt: 'p', schema })).toEqual({ who: 'Marc' });
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: schema });
  });

  /** A fetch that answers instantly for `fast` and otherwise waits until its signal aborts. */
  const slowExcept = (fast: string) =>
    vi.fn((url: string, init?: RequestInit) =>
      url.includes(`/${fast}:`)
        ? Promise.resolve(Response.json(text('{"who":"Marc"}', 'STOP')))
        : new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    );

  it('moves on when a model is too slow to answer', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = slowExcept('m2');
    vi.stubGlobal('fetch', fetchMock);
    const result = new Gemini('key', ['m1', 'm2']).json({ system: 's', prompt: 'p', schema: {} });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await result).toEqual({ who: 'Marc' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops on the caller's abort instead of trying the next model", async () => {
    const fetchMock = slowExcept('none');
    vi.stubGlobal('fetch', fetchMock);
    const caller = new AbortController();
    const result = new Gemini('key', ['m1', 'm2']).json({ system: 's', prompt: 'p', schema: {}, signal: caller.signal });
    caller.abort();
    await expect(result).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('sanitizeSpec', () => {
  it('clamps an untrusted model reply to the spec shape', () => {
    expect(
      sanitizeSpec({
        taskType: 'poem' as never,
        style: ' 轻松 ',
        audience: 42 as never,
        constraints: ['a', '', 'b', 'c', 'd', 'e', 'f'],
        ignored: undefined,
      }),
    ).toEqual({ taskType: 'dialogue', style: '轻松', audience: '', constraints: ['a', 'b', 'c', 'd', 'e'], ignored: [] });
  });
});
