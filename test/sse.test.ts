import { describe, expect, it } from 'vitest';
import { encodeSse, readSse, SseParser } from '../src/shared/sse';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

describe('SseParser', () => {
  it('round-trips what encodeSse writes', () => {
    const parser = new SseParser();
    expect(parser.push(encodeSse('delta', { text: '你好' }))).toEqual([{ event: 'delta', data: '{"text":"你好"}' }]);
  });

  it('handles CRLF split between chunks (as Gemini sends it)', () => {
    const parser = new SseParser();
    expect(parser.push('data: {"a":1}\r')).toEqual([]);
    expect(parser.push('\n\r\ndata: {"b"')).toEqual([{ event: 'message', data: '{"a":1}' }]);
    expect(parser.push(':2}\r\n\r\n')).toEqual([{ event: 'message', data: '{"b":2}' }]);
  });

  it('joins multi-line data and skips comments', () => {
    const parser = new SseParser();
    expect(parser.push(': keep-alive\n\nevent: x\ndata: one\ndata: two\n\n')).toEqual([{ event: 'x', data: 'one\ntwo' }]);
  });
});

describe('readSse', () => {
  it('keeps a UTF-8 character that is split across network chunks', async () => {
    const bytes = new TextEncoder().encode(encodeSse('delta', { text: '中文' }));
    const cut = bytes.indexOf(0xe4) + 1; // inside the first byte sequence of 中
    const messages = await collect(readSse(streamOf([bytes.slice(0, cut), bytes.slice(cut)])));
    expect(JSON.parse(messages[0].data)).toEqual({ text: '中文' });
  });

  it('flushes a final message without a trailing blank line', async () => {
    const messages = await collect(readSse(streamOf([new TextEncoder().encode('data: last')])));
    expect(messages).toEqual([{ event: 'message', data: 'last' }]);
  });
});
