import { connect } from 'cloudflare:sockets';
import type { Fetcher } from './innertube';

const CRLF2 = new Uint8Array([13, 10, 13, 10]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A minimal `fetch` that tunnels HTTPS through an HTTP proxy, for when YouTube blocks the Worker's IP.
 *
 * Workers' `fetch()` cannot use a proxy, so this speaks HTTP/1.1 over a raw TCP socket: `CONNECT` to
 * the proxy, upgrade the tunnel to TLS with the target host via `startTls()`, then send a single
 * request with `Connection: close` and read the response to EOF.
 */
export function proxyFetcher(proxyUrl: string, timeoutMs = 20_000): Fetcher {
  const proxy = new URL(proxyUrl);
  const credentials = proxy.username ? `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}` : '';

  return async (input, init = {}) => {
    const target = new URL(input);
    let socket = connect({ hostname: proxy.hostname, port: Number(proxy.port) || 80 }, { secureTransport: 'starttls', allowHalfOpen: false });
    const timer = setTimeout(() => void socket.close().catch(() => {}), timeoutMs);
    try {
      const authority = `${target.hostname}:${target.port || 443}`;
      const auth = credentials ? `Proxy-Authorization: Basic ${btoa(credentials)}\r\n` : '';
      await write(socket, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
      const reply = await readUntilHeadEnd(socket);
      const status = statusOf(reply);
      if (status !== 200) throw new Error(`proxy refused CONNECT with HTTP ${status}`);

      socket = socket.startTls({ expectedServerHostname: target.hostname });
      await write(socket, serializeRequest(target, init));
      return parseResponse(await readToEnd(socket));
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
function serializeRequest(target: URL, init: RequestInit): Uint8Array {
  const body = typeof init.body === 'string' ? encoder.encode(init.body) : new Uint8Array();
  const head = [`${init.method ?? 'GET'} ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
  new Headers(init.headers).forEach((value, name) => head.push(`${name}: ${value}`));
  head.push('Accept: */*');
  if (body.length) head.push(`Content-Length: ${body.length}`);
  head.push('Connection: close');
  return concat([encoder.encode(`${head.join('\r\n')}\r\n\r\n`), body]);
}

function parseResponse(raw: Uint8Array): Response {
  const headEnd = indexOf(raw, CRLF2);
  if (headEnd === -1) throw new Error(`malformed HTTP response from proxy tunnel (${raw.length} bytes)`);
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

/** Reads the proxy's reply to CONNECT. Nothing follows the head until we start TLS, so this cannot over-read. */
async function readUntilHeadEnd(socket: Socket): Promise<string> {
  const reader = socket.readable.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (indexOf(concat(chunks), CRLF2) !== -1) break;
    }
  } finally {
    reader.releaseLock();
  }
  return decoder.decode(concat(chunks));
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
