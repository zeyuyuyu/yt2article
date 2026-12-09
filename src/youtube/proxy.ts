import { connect } from 'cloudflare:sockets';
import type { Fetcher } from './innertube';

const CRLF2 = new Uint8Array([13, 10, 13, 10]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A minimal `fetch` through an HTTP proxy, for when YouTube blocks the Worker's IP.
 *
 * Workers' `fetch()` cannot use a proxy, so this speaks HTTP/1.1 over a raw TCP socket. The request goes
 * to the proxy in absolute form (`GET https://www.youtube.com/… HTTP/1.1`) and the proxy makes the TLS
 * connection to YouTube. The usual `CONNECT` tunnel plus `startTls()` works under `wrangler dev` but not
 * on Cloudflare's edge: there `startTls()` ignores `expectedServerHostname` and handshakes for the
 * proxy's address, so YouTube never gets the right server name. The leg to the proxy is plain text; it
 * carries public video data and the proxy password, which `CONNECT` sends in the clear as well.
 */
export function proxyFetcher(proxyUrl: string, timeoutMs = 10_000): Fetcher {
  const proxy = new URL(proxyUrl);
  const auth = proxy.username ? btoa(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`) : '';

  return async (input, init = {}) => {
    const socket = connect({ hostname: proxy.hostname, port: Number(proxy.port) || 80 });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void socket.close().catch(() => {});
    }, timeoutMs);
    try {
      await write(socket, serializeRequest(new URL(input), init, auth));
      const raw = await readToEnd(socket);
      if (timedOut) throw new Error(`proxy gave no complete answer within ${timeoutMs} ms`);
      const response = parseResponse(raw);
      // The proxy's own failures (bad credentials, upstream unreachable) mean "try another route".
      if (response.status === 407 || response.status >= 500) throw new Error(`proxy answered HTTP ${response.status}`);
      return response;
    } finally {
      clearTimeout(timer);
      await socket.close().catch(() => {});
    }
  };
}

/**
 * Writes the request head in the order real clients use, Host first. `Headers` iterates alphabetically,
 * which put Host after Content-Type, and YouTube's bot check refused every such request through a proxy
 * that passed plain curl. No Accept-Encoding, so the body comes back uncompressed.
 */
export function serializeRequest(target: URL, init: RequestInit, auth = ''): Uint8Array {
  const body = typeof init.body === 'string' ? encoder.encode(init.body) : new Uint8Array();
  const head = [`${init.method ?? 'GET'} ${target.href} HTTP/1.1`, `Host: ${target.host}`];
  new Headers(init.headers).forEach((value, name) => head.push(`${name}: ${value}`));
  head.push('Accept: */*');
  if (body.length) head.push(`Content-Length: ${body.length}`);
  if (auth) head.push(`Proxy-Authorization: Basic ${auth}`);
  head.push('Connection: close');
  return concat([encoder.encode(`${head.join('\r\n')}\r\n\r\n`), body]);
}

function parseResponse(raw: Uint8Array): Response {
  const headEnd = indexOf(raw, CRLF2);
  if (headEnd === -1) throw new Error(`malformed HTTP response from proxy (${raw.length} bytes)`);
  const [statusLine, ...lines] = decoder.decode(raw.subarray(0, headEnd)).split('\r\n');
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  let body = raw.subarray(headEnd + 4);
  if (/chunked/i.test(headers.get('transfer-encoding') ?? '')) body = dechunk(body);
  for (const name of ['transfer-encoding', 'content-length', 'connection']) headers.delete(name);
  return new Response(body, { status: statusOf(statusLine), headers });
}

/** Decodes `Transfer-Encoding: chunked`: `<hex size>\r\n<bytes>\r\n` … `0\r\n\r\n`. */
export function dechunk(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let offset = 0;
  while (offset < data.length) {
    const lineEnd = indexOf(data, CRLF2.subarray(0, 2), offset);
    if (lineEnd === -1) break;
    const size = parseInt(decoder.decode(data.subarray(offset, lineEnd)).split(';')[0], 16);
    if (!size) break;
    parts.push(data.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return concat(parts);
}

function statusOf(head: string): number {
  return Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
}

async function write(socket: Socket, data: string | Uint8Array): Promise<void> {
  const writer = socket.writable.getWriter();
  try {
    await writer.write(typeof data === 'string' ? encoder.encode(data) : data);
  } finally {
    writer.releaseLock();
  }
}

async function readToEnd(socket: Socket): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = socket.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(chunks);
    chunks.push(value);
  }
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
