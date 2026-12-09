import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchYouTubeTranscript, parseTimedText, pickTrack, type Route } from '../src/youtube/innertube';
import { connect } from 'cloudflare:sockets';
import { dechunk, proxyFetcher } from '../src/youtube/proxy';
import { parsePastedTranscript, transcriptToPrompt, type Transcript } from '../src/youtube/transcript';
import { parseVideoId } from '../src/youtube/url';

vi.mock('cloudflare:sockets', () => ({ connect: vi.fn() }));

describe('parseVideoId', () => {
  const id = 'xRh2sVcNXQ8';
  it.each([
    id,
    `https://www.youtube.com/watch?v=${id}`,
    `https://www.youtube.com/watch?v=${id}&t=551s&list=PL123`,
    `youtube.com/watch?v=${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube-nocookie.com/embed/${id}`,
  ])('accepts %s', (input) => {
    expect(parseVideoId(input)).toBe(id);
  });

  it.each(['', 'hello', 'https://vimeo.com/123456', `https://evil.com/watch?v=${id}`, 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/'])(
    'rejects %s',
    (input) => {
      expect(parseVideoId(input)).toBeUndefined();
    },
  );
});

describe('parseTimedText', () => {
  it('reads the classic format and decodes double-escaped entities', () => {
    const xml = '<?xml version="1.0"?><transcript><text start="0.32" dur="2.1">it&amp;#39;s  a\nnew wave</text><text start="2.5" dur="1">&lt;b&gt;AI&lt;/b&gt; &amp;amp; chips</text></transcript>';
    expect(parseTimedText(xml)).toEqual([
      { start: 0.32, text: "it's a new wave" },
      { start: 2.5, text: 'AI & chips' },
    ]);
  });

  it('reads the srv3 format', () => {
    const xml = '<timedtext><body><p t="1200" d="2000"><s>hello</s><s> world</s></p><p t="4000" d="10"></p></body></timedtext>';
    expect(parseTimedText(xml)).toEqual([{ start: 1.2, text: 'hello world' }]);
  });
});

describe('pickTrack', () => {
  const asrEn = { baseUrl: 'asr-en', languageCode: 'en', kind: 'asr' };
  const manualEn = { baseUrl: 'en-US', languageCode: 'en-US' };
  const manualDe = { baseUrl: 'de', languageCode: 'de' };

  it('prefers human captions in the spoken language', () => {
    expect(pickTrack([manualDe, asrEn, manualEn])?.baseUrl).toBe('en-US');
  });
  it('falls back to the auto-generated track, then any human track', () => {
    expect(pickTrack([manualDe, asrEn])?.baseUrl).toBe('asr-en');
    expect(pickTrack([manualDe])?.baseUrl).toBe('de');
    expect(pickTrack([])).toBeUndefined();
  });
  it('takes the spoken language from the original audio track when the video has AI dubs', () => {
    const asrAr = { baseUrl: 'asr-ar', languageCode: 'ar', kind: 'asr' };
    const manualZh = { baseUrl: 'zh', languageCode: 'zh-Hans' };
    expect(pickTrack([asrAr, manualZh, asrEn], 'en-US')?.baseUrl).toBe('asr-en');
  });
  it('prefers Chinese human captions when nothing says what is spoken', () => {
    const manualZh = { baseUrl: 'zh', languageCode: 'zh-Hans' };
    expect(pickTrack([manualEn, manualZh])?.baseUrl).toBe('zh');
  });
});

describe('parsePastedTranscript', () => {
  it('reads SRT', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello there\n\n2\n00:01:05,500 --> 00:01:07,000\nSecond <i>line</i>\n';
    expect(parsePastedTranscript(srt)).toEqual({ timed: true, segments: [{ start: 1, text: 'Hello there' }, { start: 65, text: 'Second line' }] });
  });

  it('reads WebVTT and drops the repeated lines of rolling captions', () => {
    const vtt = 'WEBVTT\nKind: captions\n\n00:00.000 --> 00:02.000\nfirst words\n\n00:02.000 --> 00:04.000\nfirst words\nmore words\n';
    expect(parsePastedTranscript(vtt).segments).toEqual([
      { start: 0, text: 'first words' },
      { start: 2, text: 'more words' },
    ]);
  });

  it("reads a copy of YouTube's transcript panel", () => {
    const panel = '0:00\n0 seconds\nthis new wave of AI companies\n1:08:44\n1 hour, 8 minutes, 44 seconds\nsociety adopts AI';
    expect(parsePastedTranscript(panel)).toEqual({
      timed: true,
      segments: [
        { start: 0, text: 'this new wave of AI companies' },
        { start: 4124, text: 'society adopts AI' },
      ],
    });
  });

  it('reads [m:ss] lines and plain text', () => {
    expect(parsePastedTranscript('[1:51] What inning are we in?').segments).toEqual([{ start: 111, text: 'What inning are we in?' }]);
    expect(parsePastedTranscript('Just some text.\nMore text.')).toEqual({ timed: false, segments: [{ start: 0, text: 'Just some text. More text.' }] });
  });

  it('rejects input without text', () => {
    expect(() => parsePastedTranscript('\n\n1\n')).toThrow('没有可用的文本');
  });
});

describe('transcriptToPrompt', () => {
  const video = { videoId: 'x', title: 't', author: 'a' };

  it('merges segments into timestamped paragraphs of about 45 seconds', () => {
    const transcript: Transcript = {
      video,
      timed: true,
      segments: [
        { start: 0, text: 'a' },
        { start: 20, text: 'b' },
        { start: 46, text: 'c' },
        { start: 60, text: 'd' },
      ],
    };
    expect(transcriptToPrompt(transcript)).toEqual({ text: '[0:00] a b c\n[1:00] d', truncated: false });
  });

  it('leaves timestamps out for untimed text', () => {
    const transcript: Transcript = { video, timed: false, segments: [{ start: 0, text: 'plain' }] };
    expect(transcriptToPrompt(transcript).text).toBe('plain');
  });
});

describe('dechunk', () => {
  it('decodes chunked transfer encoding', () => {
    const body = new TextEncoder().encode('5\r\nhello\r\n7;ext=1\r\n, world\r\n0\r\n\r\n');
    expect(new TextDecoder().decode(dechunk(body))).toBe('hello, world');
  });
});

describe('proxyFetcher', () => {
  /** A socket that records what is written and answers with `reply`, the way a proxy closes after one response. */
  function fakeSocket(reply: string) {
    const written: string[] = [];
    const socket = {
      writable: new WritableStream<Uint8Array>({ write: (chunk) => void written.push(new TextDecoder().decode(chunk)) }),
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(reply));
          controller.close();
        },
      }),
      close: async () => {},
    };
    vi.mocked(connect).mockReturnValue(socket as never);
    return written;
  }

  it('sends the request in absolute form so the proxy makes the TLS connection', async () => {
    const written = fakeSocket('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/xml\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
    const fetch = proxyFetcher('http://user:p%40ss@203.0.113.7:6000');
    const response = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(connect).toHaveBeenCalledWith({ hostname: '203.0.113.7', port: 6000 });
    expect(written.join('')).toBe(
      [
        'POST https://www.youtube.com/youtubei/v1/player?prettyPrint=false HTTP/1.1',
        'Host: www.youtube.com',
        'content-type: application/json',
        'Accept: */*',
        'Content-Length: 2',
        `Proxy-Authorization: Basic ${btoa('user:p@ss')}`,
        'Connection: close',
        '',
        '{}',
      ].join('\r\n'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/xml');
    expect(await response.text()).toBe('hello');
  });

  it("treats the proxy's own failure as a broken route", async () => {
    fakeSocket('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    await expect(proxyFetcher('http://user:wrong@203.0.113.7:6000')('https://www.youtube.com/')).rejects.toThrow('proxy answered HTTP 407');
  });
});

describe('fetchYouTubeTranscript routes', () => {
  const player = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'abc', title: 'Talk', author: 'Channel', lengthSeconds: '60' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&fmt=srv3', languageCode: 'en', kind: 'asr' }] } },
  };
  const botCheck = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  const captions = '<transcript><text start="1.5" dur="2">hello &amp;amp; world</text></transcript>';
  const route = (name: string, respond: (isPlayer: boolean) => Response | Promise<Response>): Route & { fetch: ReturnType<typeof vi.fn> } => ({
    name,
    fetch: vi.fn(async (url: string) => respond(url.includes('/player'))),
  });

  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('lets each request take the first route YouTube accepts', async () => {
    // What production showed: the Worker's IP fails the player's bot check, the proxy passes it but is
    // rate-limited on captions, and the caption URL works from anywhere.
    const direct = route('direct', (isPlayer) => (isPlayer ? Response.json(botCheck) : new Response(captions)));
    const proxy = route('proxy', (isPlayer) => (isPlayer ? Response.json(player) : new Response('', { status: 429 })));
    const transcript = await fetchYouTubeTranscript('abc', [direct, proxy]);
    expect(transcript.segments).toEqual([{ start: 1.5, text: 'hello & world' }]);
    expect(direct.fetch).toHaveBeenCalledTimes(2);
    expect(proxy.fetch).toHaveBeenCalledTimes(1);
  });

  it('moves on when a route itself fails', async () => {
    const broken = route('proxy 1', () => Promise.reject(new Error('proxy answered HTTP 502')));
    const working = route('proxy 2', (isPlayer) => (isPlayer ? Response.json(player) : new Response(captions)));
    expect((await fetchYouTubeTranscript('abc', [broken, working])).video.title).toBe('Talk');
  });

  it('does not retry a definite answer', async () => {
    const direct = route('direct', () => Response.json({ playabilityStatus: { status: 'ERROR', reason: 'This video is unavailable' } }));
    const proxy = route('proxy', () => Response.json(player));
    await expect(fetchYouTubeTranscript('abc', [direct, proxy])).rejects.toMatchObject({ code: 'VIDEO_UNAVAILABLE' });
    expect(proxy.fetch).not.toHaveBeenCalled();
  });

  it('reports the block when every route is refused', async () => {
    const direct = route('direct', () => Response.json(botCheck));
    const proxy = route('proxy', () => new Response('', { status: 429 }));
    await expect(fetchYouTubeTranscript('abc', [direct, proxy])).rejects.toMatchObject({ code: 'YOUTUBE_BLOCKED' });
  });
});
